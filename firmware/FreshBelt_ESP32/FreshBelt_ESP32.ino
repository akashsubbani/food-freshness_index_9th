/*
  FreshBelt: ESP32 conveyor for the FreshScan food freshness app.

  Three stages along the belt:
    1. SCAN   at the start: the belt stops with the food card under the camera,
              tells the app over Bluetooth (BLE), and the app sends the result back.
    2. SERVO  half way: if the card is SPOILED the servo arm closes across the belt
              by itself, the card is pushed off into the tray underneath, and the arm
              goes back to its default angle. For good food the arm never moves.
    3. END    good cards ride past the open arm and fall into the box at the end.

  The belt motor (60 RPM gear motor on an L298N) is automatic (stops for every scan
  and moves on by itself) or manual (switched on and off by hand). The servo is
  always automatic.
  STOP push button on the box stops the belt at once (any time). START button
  (optional) starts it again; the app's Start / Stop buttons do the same.

  Board: ESP32 DevKit V1 ("ESP32 Dev Module"). Board package esp32 2.x, 3.x or 4.x.
  Library: "LiquidCrystal I2C" by Frank de Brabander (only if you fit the LCD,
  but it must be installed to compile).

  How the belt knows where a card is: there is no encoder, so it adds up motor
  speed x time. All travel times (runMs, gateMs, clearMs) are "at 30 RPM" and are
  rescaled by themselves when the speed changes.

  How the belt knows where to stop (automatic motor):
    Timed mode  (MODE|T): run for runMs, stop, scan, repeat. Space items evenly.
    Sensor mode (MODE|S): run until the IR sensor at the camera sees an item.

  Bluetooth: Nordic UART Service, device name "FreshBelt". One command per line,
  fields separated by '|'.
    App -> ESP32
      RUN                         start the belt (automatic: scan cycle, manual: motor on)
      STOP                        stop everything (manual: motor off)
      MOTOR|A  or  MOTOR|M        automatic or manual motor (stops the belt)
      RPM|n                       belt motor speed, 15-60 RPM (40 is the safe speed)
      MODE|T  or  MODE|S          timed or sensor mode
      CFG|runMs|rpm|dwellMs|timeoutMs|settleMs|gateMs|clearMs
                                  gateMs = travel from camera to servo arm,
                                  clearMs = how long the arm stays closed after that
      SORT|1  or  SORT|0          sorter servo on / off
      SA|start|stop               servo default and push angles (0-180), e.g. SA|0|90
      TSORT                       test the sorter arm once (belt must be stopped)
      TMOTOR|F|ms  or  TMOTOR|B|ms   motor test: turn forward / backward for ms, then stop
                                  (belt must be stopped and empty; forgets cards on the belt)
      R|n|verdict|index|label     result for item n (verdict fresh/soon/spoiled/other/unsure)
                                  n = 0: checked by hand, the card now under the camera
                                  (manual motor, or automatic while the belt is stopped)
      JOG|ms                      move the belt for ms then stop (to position food)
      PING
    ESP32 -> App
      HELLO|FreshBelt|2.3|mode|runMs|rpm|dwellMs|timeoutMs|settleMs|sort|count|start|stop|motor|gateMs|clearMs
      STATE|moving / STATE|waiting|n / STATE|showing / STATE|manual / STATE|stopped
      STATE|testing|F or B        motor test running
      RPM|n, MOTOR|A or M         speed / motor mode changed
      AT|n                        item n is under the camera, please scan
      CARD|n|verdict|push         card n was scanned and is being followed (push 1 = will be pushed off)
      EMPTY|n                     no card there ("other"): not followed, number n is used again
      GATE|1|n  or  GATE|0        servo arm closed for card n (0 = test) / going back to its default angle
      DONE|n|verdict|bin          card n passed the servo: bin "spoiled" = tray, "belt" = rides to the end
      BTN|stop  or  BTN|start     a button on the box was pressed
      PONG, ERR|message
  The same commands work from the Serial Monitor at 115200 baud.
*/

#include <Arduino.h>
#include <esp_arduino_version.h>
#include <Wire.h>
#include <LiquidCrystal_I2C.h>
#include <Preferences.h>
#if ESP_ARDUINO_VERSION_MAJOR >= 4
  #include <BLE.h>          // unified BLE API (board package 4.x)
  #define NEW_BLE_API 1
#else
  #include <BLEDevice.h>    // classic BLEDevice API (board package 2.x / 3.x)
  #include <BLEServer.h>
  #include <BLEUtils.h>
  #include <BLE2902.h>
  #define NEW_BLE_API 0
#endif

// ---------------- Pins ----------------
// L298N channel A drives the belt motor. If you have two gear motors, wire the
// second to channel B: it gets the same signals (ENB 32, IN3 14, IN4 33).
const int PIN_ENA = 25, PIN_IN1 = 26, PIN_IN2 = 27;
const int PIN_ENB = 32, PIN_IN3 = 14, PIN_IN4 = 33;
const int PIN_IR = 34;          // IR obstacle sensor OUT (FC-51 / TCRT5000), LOW = item seen
const int PIN_SERVO = 13;       // sorter servo (MG996R) signal: own 5-6 V supply, common GND
const int PIN_BTN_STOP = 15;    // STOP push button to GND (internal pull-up)
const int PIN_BTN_START = 5;    // optional START push button to GND (internal pull-up)
const int PIN_LED_GREEN = 18, PIN_LED_YELLOW = 19, PIN_LED_RED = 23;
const int PIN_BUZZER = 4;       // active buzzer (+ to pin, - to GND)
const int PIN_STATUS_LED = 2;   // on-board blue LED: on while the app is connected
const int PIN_SDA = 21, PIN_SCL = 22;   // optional 20x4 or 16x2 I2C LCD

const bool MOTOR_REVERSED = false;      // flip if the belt runs the wrong way
const int LCD_COLS = 20, LCD_ROWS = 4;  // set 16, 2 for a 16x2 LCD

// Sorter: an arm half way along the belt. It rests out of the way and closes across
// the belt only for SPOILED food, which then falls into the tray underneath. Angles
// can be changed from the app.
const int DEF_SORT_REST = 0, DEF_SORT_PUSH = 90;
const int SORT_TEST_HOLD_MS = 500;     // TSORT: how long the test push is held
const int SERVO_STEP_DEG = 4, SERVO_STEP_MS = 10;   // arm speed (90 degrees in about 0.23 s)// "Eat soon" is still edible, so it stays on the belt. Set true to push it off too.
const bool PUSH_EAT_SOON = false;
const int SERVO_MIN_US = 500, SERVO_MAX_US = 2400;

// ---------------- Defaults (changed from the app, saved in flash) ----------------
const int MOTOR_MAX_RPM = 60;          // your gear motor's speed at full voltage
const int SAFE_RPM = 40;               // default; faster than this and cards may slip
const int REF_RPM = 30;                // travel times are given at this speed (don't change)
const int MIN_RPM = 15;                // slower than this and the motor may stall
// Travel times at REF_RPM (measure them on your belt, then set them in the app).
const uint32_t DEF_RUN_MS = 3500;      // timed mode: how long the belt moves between scans
const uint32_t DEF_GATE_MS = 2000;     // from the camera to the servo arm
const uint32_t DEF_CLEAR_MS = 1000;    // arm stays closed this long after the card arrives
const uint32_t DEF_DWELL_MS = 1500;    // how long the result is shown before moving on
const uint32_t DEF_TIMEOUT_MS = 10000; // move on if the app sends no result
const uint32_t DEF_SETTLE_MS = 500;    // wait after stopping so the camera image is sharp
const uint32_t SENSOR_STOP_DELAY_MS = 150;  // sensor mode: keep moving a bit to centre the item
const uint32_t SENSOR_MAX_RUN_MS = 20000;   // sensor mode: stop if nothing arrives

const char *BLE_NAME = "FreshBelt";
const char *FW_VERSION = "2.3";

#define NUS_SERVICE "6E400001-B5A3-F393-E0A9-E50E24DCCA9E"
#define NUS_RX      "6E400002-B5A3-F393-E0A9-E50E24DCCA9E"  // app writes here
#define NUS_TX      "6E400003-B5A3-F393-E0A9-E50E24DCCA9E"  // board notifies here

#if NEW_BLE_API
BLEServer server;
BLECharacteristic txChar;
#else
BLEServer *server = nullptr;
BLECharacteristic *txChar = nullptr;
#endif
volatile bool phoneConnected = false;
bool wasConnected = false;
portMUX_TYPE rxMux = portMUX_INITIALIZER_UNLOCKED;
String rxBuffer;

// ---------------- State ----------------
enum Phase { STOPPED, MOVING, SETTLING, WAITING, SHOWING, JOGGING, MANUAL, TESTING };
Phase phase = STOPPED;
uint32_t phaseAt = 0;           // millis() when the phase started
bool sensorMode = false;
bool sortOn = true;
int sortRest, sortPush;
bool autoMotor = true;          // false = the motor is switched on and off by hand
int servoNow = 90;
uint32_t runMs, dwellMs, timeoutMs, settleMs, gateMs, clearMs;
int rpm;
uint32_t itemNo = 0;            // items scanned since power on
uint32_t jogMs = 0;
uint32_t motorTestMs = 0;       // TMOTOR: how long and which way
bool motorTestBack = false;
bool sensorArmed = true;        // sensor mode: wait for the last item to clear first
uint32_t irLowSince = 0;
int counts[3] = {0, 0, 0};      // fresh, soon, spoiled since power on

// Cards between the camera and the servo arm, oldest first.
struct Card { uint32_t n; String verdict; bool push; uint32_t from; };
const int MAX_CARDS = 16;
Card cards[MAX_CARDS];
int cardN = 0;
uint32_t odo = 0, odoAt = 0;    // belt travel: motor duty x ms (wraps safely)
uint32_t stepFrom = 0;          // odo when this move started
uint32_t gateCard = 0;          // card the arm is closed for, 0 = arm at rest
bool armHold = false;           // after STOP: don't swing the arm out until the belt runs again
bool rescan = false;            // stopped before the card under the camera had a result
uint32_t testAt = 0;            // TSORT running since, 0 = no test

Preferences prefs;
LiquidCrystal_I2C *lcd = nullptr;

// ---------------- Helpers ----------------
void notify(const String &msg) {
  Serial.println("-> " + msg);
  if (!phoneConnected) return;
#if NEW_BLE_API
  txChar.setValue((const uint8_t *)msg.c_str(), msg.length());
  txChar.notify();
#else
  if (!txChar) return;
  txChar->setValue((uint8_t *)msg.c_str(), msg.length());
  txChar->notify();
#endif
  delay(8);
}

int splitFields(const String &line, String *f, int maxF) {
  int n = 0, start = 0;
  while (n < maxF) {
    int bar = line.indexOf('|', start);
    if (bar < 0 || n == maxF - 1) { f[n++] = line.substring(start); break; }
    f[n++] = line.substring(start, bar);
    start = bar + 1;
  }
  return n;
}

String clean(const String &s, unsigned maxLen) {
  String out;
  for (unsigned i = 0; i < s.length() && out.length() < maxLen; i++) {
    char c = s[i];
    if (c >= 32 && c <= 126 && c != '|') out += c;
  }
  out.trim();
  return out;
}

void setPhase(Phase p) { phase = p; phaseAt = millis(); }

// ---------------- PWM (LEDC, no extra library) ----------------
// Channels for board package 2.x; 3.x/4.x attach by pin.
const int CH_ENA = 0, CH_ENB = 1, CH_SERVO = 2;
const int MOTOR_FREQ = 1000, MOTOR_BITS = 8;
const int SERVO_FREQ = 50, SERVO_BITS = 14;

void pwmAttach(int pin, int ch, int freq, int bits) {
#if ESP_ARDUINO_VERSION_MAJOR >= 3
  ledcAttach(pin, freq, bits);
#else
  ledcSetup(ch, freq, bits);
  ledcAttachPin(pin, ch);
#endif
}
void pwmWrite(int pin, int ch, uint32_t duty) {
#if ESP_ARDUINO_VERSION_MAJOR >= 3
  ledcWrite(pin, duty);
#else
  ledcWrite(ch, duty);
#endif
}

// ---------------- Motor ----------------
int motorDuty = 0;      // current 0-255

void motorDirection() {
  bool a = MOTOR_REVERSED == (phase == TESTING && motorTestBack);
  digitalWrite(PIN_IN1, a ? HIGH : LOW);  digitalWrite(PIN_IN2, a ? LOW : HIGH);
  digitalWrite(PIN_IN3, a ? HIGH : LOW);  digitalWrite(PIN_IN4, a ? LOW : HIGH);
}
int dutyFor(int r) { return constrain(r, 0, MOTOR_MAX_RPM) * 255 / MOTOR_MAX_RPM; }
// Belt travel so far, and the travel that takes ms at REF_RPM.
uint32_t travelNow() {
  uint32_t now = millis();
  odo += (uint32_t)motorDuty * (now - odoAt);
  odoAt = now;
  return odo;
}
uint32_t travelFor(uint32_t ms) { return ms * dutyFor(REF_RPM); }

void motorDuty_(int d) {
  travelNow();                  // count the travel at the old speed first
  motorDuty = constrain(d, 0, 255);
  pwmWrite(PIN_ENA, CH_ENA, motorDuty);
  pwmWrite(PIN_ENB, CH_ENB, motorDuty);
}
// Soft start: gear motors and belts slip less, battery sags less.
void motorStart() {
  armHold = false;
  motorDirection();
  int target = dutyFor(rpm);
  for (int d = motorDuty; d < target; d += 15) { motorDuty_(d); delay(12); }
  motorDuty_(target);
}
// Gentle stop for normal stops, so food tokens don't slide forward.
void motorSoftStop() {
  for (int d = motorDuty; d > 0; d -= 20) { motorDuty_(d); delay(10); }
  motorDuty_(0);
  digitalWrite(PIN_IN1, LOW); digitalWrite(PIN_IN2, LOW);
  digitalWrite(PIN_IN3, LOW); digitalWrite(PIN_IN4, LOW);
}
// Instant stop (STOP button, app Stop, errors).
void motorStop() {
  motorDuty_(0);
  digitalWrite(PIN_IN1, LOW); digitalWrite(PIN_IN2, LOW);   // brake
  digitalWrite(PIN_IN3, LOW); digitalWrite(PIN_IN4, LOW);
}

// ---------------- Sorter servo ----------------
void servoAngle(int a) {
  int us = map(constrain(a, 0, 180), 0, 180, SERVO_MIN_US, SERVO_MAX_US);
  pwmWrite(PIN_SERVO, CH_SERVO, (uint32_t)us * ((1UL << SERVO_BITS) - 1) / 20000UL);
}
void endServoTest() { if (testAt) { testAt = 0; notify("GATE|0"); } }
// The arm moves a few degrees at a time from loop(), so STOP always works at once.
void updateServo() {
  static uint32_t stepAt = 0;
  if (testAt && servoNow == sortPush && millis() - testAt >= (uint32_t)SORT_TEST_HOLD_MS) endServoTest();
  bool out = gateCard || testAt;
  if (out && armHold) return;
  int target = out ? sortPush : sortRest;
  if (servoNow == target) return;
  if (testAt) testAt = millis();        // hold time starts when the arm gets there
  if (millis() - stepAt < (uint32_t)SERVO_STEP_MS) return;
  stepAt = millis();
  servoNow += constrain(target - servoNow, -SERVO_STEP_DEG, SERVO_STEP_DEG);
  servoAngle(servoNow);
}
// ---------------- LEDs / buzzer ----------------
void lights(bool g, bool y, bool r) {
  digitalWrite(PIN_LED_GREEN, g); digitalWrite(PIN_LED_YELLOW, y); digitalWrite(PIN_LED_RED, r);
}
int beepsLeft = 0, beepMs = 0;      // on and off periods still to go
uint32_t beepAt = 0;
void beep(int times, int ms) {
  beepsLeft = times * 2 - 1; beepMs = ms; beepAt = millis();
  digitalWrite(PIN_BUZZER, HIGH);
}
void updateBeep() {
  if (!beepsLeft || millis() - beepAt < (uint32_t)beepMs) return;
  beepAt = millis();
  beepsLeft--;
  digitalWrite(PIN_BUZZER, beepsLeft % 2 ? HIGH : LOW);
}
// ---------------- LCD (optional) ----------------
uint8_t findLcd() {
  const uint8_t addrs[] = {0x27, 0x3F, 0x20, 0x38};
  for (uint8_t a : addrs) { Wire.beginTransmission(a); if (Wire.endTransmission() == 0) return a; }
  return 0;
}
void lcdRow(int r, const String &s) {
  if (!lcd || r >= LCD_ROWS) return;
  String t = s.substring(0, LCD_COLS);
  while ((int)t.length() < LCD_COLS) t += ' ';
  lcd->setCursor(0, r);
  lcd->print(t);
}
void lcdStatus(const String &line1, const String &line2) {
  lcdRow(0, String("FreshBelt ") + (phoneConnected ? "[app]" : "[--]"));
  lcdRow(1, line1);
  lcdRow(2, line2);
  lcdRow(3, "F" + String(counts[0]) + " S" + String(counts[1]) + " X" + String(counts[2]) + (!autoMotor ? " manual" : sensorMode ? " sensor" : " timed"));
}

// ---------------- Settings ----------------
void loadSettings() {
  prefs.begin("freshbelt", false);
  // New names: version 1 saved these as % speed and time at that speed.
  runMs = prefs.getUInt("run30", DEF_RUN_MS);
  rpm = constrain(prefs.getInt("rpm", SAFE_RPM), MIN_RPM, MOTOR_MAX_RPM);
  gateMs = prefs.getUInt("gate", DEF_GATE_MS);
  clearMs = prefs.getUInt("clear", DEF_CLEAR_MS);
  autoMotor = prefs.getBool("auto", true);
  dwellMs = prefs.getUInt("dwell", DEF_DWELL_MS);
  timeoutMs = prefs.getUInt("tout", DEF_TIMEOUT_MS);
  settleMs = prefs.getUInt("settle", DEF_SETTLE_MS);
  sensorMode = prefs.getBool("sensor", false);
  sortOn = prefs.getBool("sort", true);
  sortRest = prefs.getInt("sRest", DEF_SORT_REST);
  sortPush = prefs.getInt("sPush", DEF_SORT_PUSH);
}
void saveSettings() {
  prefs.putUInt("run30", runMs); prefs.putInt("rpm", rpm); prefs.putUInt("dwell", dwellMs);
  prefs.putUInt("tout", timeoutMs); prefs.putUInt("settle", settleMs);
  prefs.putBool("sensor", sensorMode); prefs.putBool("sort", sortOn);
  prefs.putInt("sRest", sortRest); prefs.putInt("sPush", sortPush);
  prefs.putUInt("gate", gateMs); prefs.putUInt("clear", clearMs); prefs.putBool("auto", autoMotor);
}
void sendHello() {
  notify(String("HELLO|FreshBelt|") + FW_VERSION + "|" + (sensorMode ? "S" : "T") + "|" + runMs + "|" + rpm + "|" +
         dwellMs + "|" + timeoutMs + "|" + settleMs + "|" + (sortOn ? 1 : 0) + "|" + itemNo + "|" +
         sortRest + "|" + sortPush + "|" + (autoMotor ? "A" : "M") + "|" + gateMs + "|" + clearMs);
}
void sendState() {
  switch (phase) {
    case MOVING: case JOGGING: notify("STATE|moving"); break;
    case SETTLING: case WAITING: notify("STATE|waiting|" + String(itemNo)); break;
    case SHOWING: notify("STATE|showing"); break;
    case MANUAL: notify("STATE|manual"); break;
    case TESTING: notify(String("STATE|testing|") + (motorTestBack ? "B" : "F")); break;
    default: notify("STATE|stopped");
  }
}

// ---------------- Belt cycle ----------------
void startMoving() {
  lights(false, false, false);
  sensorArmed = digitalRead(PIN_IR) == HIGH;   // if an item is still in front, wait for it to leave
  irLowSince = 0;
  rescan = false;
  stepFrom = travelNow();
  motorStart();
  setPhase(MOVING);
  sendState();
  lcdStatus("Moving...", "");
}

// RUN command or START button.
void runBelt() {
  if (autoMotor && rescan) {   // scan the waiting card first, so none slips past unchecked
    rescan = false;
    setPhase(SETTLING);
    lights(false, true, false);
    sendState();
    lcdStatus("Item " + String(itemNo), "Scanning again...");
    return;
  }
  if (autoMotor) { startMoving(); return; }
  motorStart();
  setPhase(MANUAL);
  sendState();
  lcdStatus("Motor on", String(rpm) + " RPM");
}

void arrived() {
  motorSoftStop();
  itemNo++;
  setPhase(SETTLING);
  lights(false, true, false);
  lcdStatus("Item " + String(itemNo), "Scanning...");
}

void stopAll(const char *why);

// Card itemNo has its result: show it and follow the card to the servo arm.
void finishItem(const String &verdict, int index, const String &label) {
  if (verdict == "other") {   // empty belt: don't follow it, don't wait
    notify("EMPTY|" + String(itemNo));
    itemNo--;
    lights(false, false, false);
    if (autoMotor && phase != STOPPED) startMoving();
    return;
  }
  if (cardN >= MAX_CARDS) { stopAll("Too many cards"); rescan = false; notify("ERR|Too many cards before the servo"); return; }
  String v = verdict;
  if (v == "fresh") { lights(true, false, false); beep(1, 80); }
  else if (v == "soon") { lights(false, true, false); beep(2, 80); }
  else if (v == "spoiled") { lights(false, false, true); beep(3, 120); }
  else lights(false, true, true);   // other / unsure / timeout
  String l2 = clean(label, LCD_COLS);
  String l1 = v == "fresh" ? "FRESH" : v == "soon" ? "EAT SOON" : v == "spoiled" ? "SPOILED" : v == "timeout" ? "No answer" : "Not sure";
  if (index >= 0) l1 += " " + String(index) + "/100";
  lcdStatus(l1, l2);
  bool push = sortOn && (v == "spoiled" || (v == "soon" && PUSH_EAT_SOON));
  cards[cardN].n = itemNo; cards[cardN].verdict = v; cards[cardN].push = push; cards[cardN].from = travelNow();
  cardN++;
  armHold = false;
  notify("CARD|" + String(itemNo) + "|" + v + "|" + (push ? "1" : "0"));
  if (push) lcdRow(2, "-> SPOILED tray");
  if (autoMotor && phase != STOPPED) { setPhase(SHOWING); sendState(); }   // checked by hand: the motor is left alone
}

// Follow the cards. The arm closes as soon as a spoiled card is the next one to
// reach it and stays closed until that card is in the tray. That is a distance, not a
// fixed time, so it follows the motor speed: seconds = (gateMs + clearMs) x 30 / RPM,
// and it waits while the belt is stopped. It stays open for everything else.
void updateCards() {
  uint32_t now = travelNow();
  while (cardN && now - cards[0].from >= travelFor(gateMs + clearMs)) {
    String v = cards[0].verdict;
    if (v == "fresh") counts[0]++; else if (v == "soon") counts[1]++; else if (v == "spoiled") counts[2]++;
    notify("DONE|" + String(cards[0].n) + "|" + v + "|" + (cards[0].push ? "spoiled" : "belt"));
    for (int i = 1; i < cardN; i++) cards[i - 1] = cards[i];
    cardN--;
  }
  bool want = cardN && cards[0].push;
  if (gateCard && !(want && cards[0].n == gateCard)) { gateCard = 0; notify("GATE|0"); }
  else if (!gateCard && want && !armHold && !testAt && servoNow == sortRest) {   // always back to default between pushes
    gateCard = cards[0].n;
    notify("GATE|1|" + String(gateCard));
  }
}
void stopAll(const char *why) {
  motorStop();
  armHold = true; endServoTest();
  if (phase == SETTLING || phase == WAITING) rescan = true;
  setPhase(STOPPED);
  lights(false, false, false);
  sendState();
  lcdStatus("Stopped", why);
}

void updateBelt() {
  uint32_t t = millis() - phaseAt;
  switch (phase) {
    case MOVING:
      if (!sensorMode) {
        if (travelNow() - stepFrom >= travelFor(runMs)) arrived();
      } else {
        bool seen = digitalRead(PIN_IR) == LOW;
        if (!seen) { sensorArmed = true; irLowSince = 0; }
        else if (sensorArmed) {
          if (!irLowSince) irLowSince = millis();
          if (millis() - irLowSince >= SENSOR_STOP_DELAY_MS) arrived();
        }
        if (phase == MOVING && !cardN && t >= SENSOR_MAX_RUN_MS) { stopAll("No item seen"); notify("ERR|No item reached the sensor"); }
      }
      break;
    case SETTLING:
      if (t >= settleMs) { setPhase(WAITING); notify("AT|" + String(itemNo)); }
      break;
    case WAITING:
      if (t >= timeoutMs) finishItem("timeout", -1, "");
      break;
    case SHOWING:
      if (t >= dwellMs) startMoving();
      break;
    case JOGGING:
      if (t >= jogMs) { motorSoftStop(); setPhase(STOPPED); sendState(); }
      break;
    case TESTING:
      if (t >= motorTestMs) { motorSoftStop(); setPhase(STOPPED); sendState(); lcdStatus("Motor test done", ""); }
      break;
    default: break;
  }
}

// ---------------- Buttons ----------------
// STOP is checked in every loop, and nothing there blocks while the belt runs.
bool stopPressed() {
  static uint32_t lowSince = 0;
  if (digitalRead(PIN_BTN_STOP) == LOW) {
    if (!lowSince) lowSince = millis();
    if (millis() - lowSince >= 20 && testAt) { armHold = true; endServoTest(); }
    if (millis() - lowSince >= 20 && phase != STOPPED) {
      motorStop();
      armHold = true;
      if (phase == SETTLING || phase == WAITING) rescan = true;
      phase = STOPPED; phaseAt = millis();
      lights(false, false, true);
      beep(1, 300);
      notify("BTN|stop");
      sendState();
      lcdStatus("STOPPED", "Stop button");
      return true;
    }
  } else lowSince = 0;
  return phase == STOPPED;
}
void checkStartButton() {
  static bool was = HIGH;
  static uint32_t lastAt = 0;
  bool now = digitalRead(PIN_BTN_START);
  if (was == HIGH && now == LOW && millis() - lastAt > 300 && digitalRead(PIN_BTN_STOP) == HIGH) {
    lastAt = millis();
    if (phase == STOPPED) { notify("BTN|start"); runBelt(); }
  }
  was = now;
}

// ---------------- Commands ----------------
void handleLine(String line) {
  line.trim();
  if (!line.length()) return;
  Serial.println("<- " + line);
  String f[8];
  int n = splitFields(line, f, 8);
  String cmd = f[0];
  cmd.toUpperCase();

  if (cmd == "PING") { notify("PONG"); }
  else if (cmd == "HELLO" || cmd == "?") { sendHello(); sendState(); }
  else if (cmd == "RUN") {
    if (digitalRead(PIN_BTN_STOP) == LOW) { notify("ERR|Release the STOP button first"); return; }
    if (phase == STOPPED || phase == JOGGING) runBelt(); else sendState();
  }
  else if (cmd == "STOP") { stopAll("by app"); }
  else if (cmd == "MOTOR" && n >= 2) {
    bool a = f[1].startsWith("A") || f[1].startsWith("a");
    if (a != autoMotor) { stopAll("Mode changed"); rescan = false; autoMotor = a; saveSettings(); }
    notify(String("MOTOR|") + (autoMotor ? "A" : "M"));
  }
  else if (cmd == "RPM" && n >= 2) {
    rpm = constrain(f[1].toInt(), MIN_RPM, MOTOR_MAX_RPM);
    saveSettings();
    if (motorDuty) motorStart();   // new speed straight away
    notify("RPM|" + String(rpm));
  }
  else if (cmd == "MODE" && n >= 2) {
    sensorMode = f[1].startsWith("S") || f[1].startsWith("s");
    saveSettings(); sendHello();
  }
  else if (cmd == "SORT" && n >= 2) { sortOn = f[1].toInt() == 1; saveSettings(); sendHello(); }
  else if (cmd == "SA" && n >= 3) {
    sortRest = constrain(f[1].toInt(), 0, 180); sortPush = constrain(f[2].toInt(), 0, 180);
    saveSettings(); sendHello();   // updateServo() moves the arm there
  }
  else if (cmd == "TSORT") {   // test the arm once
    if (phase != STOPPED) { notify("ERR|Stop the belt first"); return; }
    if (digitalRead(PIN_BTN_STOP) == LOW) { notify("ERR|Release the STOP button first"); return; }
    if (gateCard) { notify("ERR|A spoiled card is waiting. Start the belt first"); return; }
    if (testAt) return;
    armHold = false;
    testAt = millis();
    notify("GATE|1|0");
  }
  else if (cmd == "TMOTOR") {   // turn the motor on its own, e.g. TMOTOR|F|10000
    if (phase != STOPPED) { notify("ERR|Stop the belt first"); return; }
    if (digitalRead(PIN_BTN_STOP) == LOW) { notify("ERR|Release the STOP button first"); return; }
    if (testAt) { notify("ERR|Servo test running"); return; }
    motorTestBack = n >= 2 && (f[1].startsWith("B") || f[1].startsWith("b"));
    motorTestMs = n >= 3 ? constrain(f[2].toInt(), 500, 30000) : 10000;
    cardN = 0; rescan = false;   // positions are lost when the belt runs backward
    setPhase(TESTING);           // before motorStart(), which reads the direction from it
    motorStart();
    sendState();
    lcdStatus("Motor test", String(motorTestBack ? "Backward " : "Forward ") + String(rpm) + " RPM");
  }
  else if (cmd == "CFG" && n >= 8) {
    runMs = constrain(f[1].toInt(), 300, 20000);
    rpm = constrain(f[2].toInt(), MIN_RPM, MOTOR_MAX_RPM);
    dwellMs = constrain(f[3].toInt(), 200, 10000);
    timeoutMs = constrain(f[4].toInt(), 2000, 60000);
    settleMs = constrain(f[5].toInt(), 0, 3000);
    gateMs = constrain(f[6].toInt(), 200, 20000);
    clearMs = constrain(f[7].toInt(), 200, 5000);
    saveSettings(); sendHello();
    if (motorDuty) motorStart();   // new speed straight away
  }
  else if (cmd == "R" && n >= 3) {
    if (phase == TESTING) { notify("ERR|Motor test running"); return; }
    if (autoMotor && !(phase == STOPPED && f[1] == "0")) {
      if (phase == STOPPED && rescan) return;   // stopped meanwhile: it is scanned again on restart
      if (phase != WAITING && phase != SETTLING) { notify("ERR|Not waiting for a result"); return; }
      if ((uint32_t)f[1].toInt() != itemNo) { notify("ERR|Result for another item"); return; }
    } else {
      if (digitalRead(PIN_BTN_STOP) == LOW) { notify("ERR|Release the STOP button first"); return; }
      // Checked again before the belt moved = same card, so replace its result.
      if (cardN && cards[cardN - 1].from == travelNow()) cardN--;
      else if (rescan) rescan = false;   // the card that was waiting when the belt stopped
      else itemNo++;
    }
    String v = f[2]; v.toLowerCase();
    int idx = n >= 4 && f[3].length() ? constrain(f[3].toInt(), 0, 100) : -1;
    finishItem(v, idx, n >= 5 ? f[4] : "");
  }
  else if (cmd == "JOG" && n >= 2) {
    if (phase != STOPPED) { notify("ERR|Stop the belt first"); return; }
    jogMs = constrain(f[1].toInt(), 50, 5000);
    motorStart(); setPhase(JOGGING); sendState();
  }
  else notify("ERR|Unknown command " + clean(cmd, 12));
}

// ---------------- BLE ----------------
void queueIncoming(const String &v) {
  portENTER_CRITICAL(&rxMux);
  if (rxBuffer.length() < 1024) rxBuffer += v;
  portEXIT_CRITICAL(&rxMux);
}

#if NEW_BLE_API
static const BLEUUID SVC_UUID(NUS_SERVICE);
static const BLEUUID RX_UUID(NUS_RX);
static const BLEUUID TX_UUID(NUS_TX);
void setupBle() {
  BLE.begin(BLE_NAME);
  server = BLE.createServer();
  server.onConnect([](BLEServer &, const BLEConnInfo &) { phoneConnected = true; });
  server.onDisconnect([](BLEServer &, const BLEConnInfo &, uint8_t) { phoneConnected = false; });
  server.advertiseOnDisconnect(true);
  BLEService svc = server.createService(SVC_UUID);
  txChar = svc.createCharacteristic(TX_UUID, BLEProperty::Notify, BLEPermission::None);
  BLECharacteristic rx = svc.createCharacteristic(RX_UUID, BLEProperty::Write | BLEProperty::WriteNR, BLEPermission::WriteOpen);
  rx.onWrite([](BLECharacteristic &c, const BLEConnInfo &) { queueIncoming(c.getStringValue()); });
  server.start();
  BLE.getAdvertising().addServiceUUID(SVC_UUID);
  BLE.startAdvertising();
}
void restartAdvertising() { BLE.startAdvertising(); }
#else
class ServerCallbacks : public BLEServerCallbacks {
  void onConnect(BLEServer *) override { phoneConnected = true; }
  void onDisconnect(BLEServer *) override { phoneConnected = false; }
};
class RxCallbacks : public BLECharacteristicCallbacks {
  void onWrite(BLECharacteristic *c) override { queueIncoming(String(c->getValue().c_str())); }
};
void setupBle() {
  BLEDevice::init(BLE_NAME);
  BLEDevice::setMTU(247);   // allow messages longer than 20 bytes (HELLO)
  server = BLEDevice::createServer();
  server->setCallbacks(new ServerCallbacks());
  BLEService *svc = server->createService(NUS_SERVICE);
  txChar = svc->createCharacteristic(NUS_TX, BLECharacteristic::PROPERTY_NOTIFY);
  txChar->addDescriptor(new BLE2902());
  BLECharacteristic *rx = svc->createCharacteristic(NUS_RX, BLECharacteristic::PROPERTY_WRITE | BLECharacteristic::PROPERTY_WRITE_NR);
  rx->setCallbacks(new RxCallbacks());
  svc->start();
  BLEAdvertising *adv = BLEDevice::getAdvertising();
  adv->addServiceUUID(NUS_SERVICE);
  adv->setScanResponse(true);
  BLEDevice::startAdvertising();
}
void restartAdvertising() { BLEDevice::startAdvertising(); }
#endif

// ---------------- Arduino entry points ----------------
String serialLine;

void setup() {
  Serial.begin(115200);
  pinMode(PIN_IN1, OUTPUT); pinMode(PIN_IN2, OUTPUT); pinMode(PIN_IN3, OUTPUT); pinMode(PIN_IN4, OUTPUT);
  pinMode(PIN_IR, INPUT);   // GPIO 34 has no pull-up: the IR module drives it
  pinMode(PIN_BTN_STOP, INPUT_PULLUP);
  pinMode(PIN_BTN_START, INPUT_PULLUP);
  pinMode(PIN_LED_GREEN, OUTPUT); pinMode(PIN_LED_YELLOW, OUTPUT); pinMode(PIN_LED_RED, OUTPUT);
  pinMode(PIN_BUZZER, OUTPUT); pinMode(PIN_STATUS_LED, OUTPUT);
  digitalWrite(PIN_BUZZER, LOW);

  pwmAttach(PIN_ENA, CH_ENA, MOTOR_FREQ, MOTOR_BITS);
  pwmAttach(PIN_ENB, CH_ENB, MOTOR_FREQ, MOTOR_BITS);
  motorStop();
  pwmAttach(PIN_SERVO, CH_SERVO, SERVO_FREQ, SERVO_BITS);
  loadSettings();
  servoNow = sortRest;
  servoAngle(sortRest);

  Wire.begin(PIN_SDA, PIN_SCL);
  uint8_t addr = findLcd();
  if (addr) {
    lcd = new LiquidCrystal_I2C(addr, LCD_COLS, LCD_ROWS);
    lcd->init();
    lcd->backlight();
    Serial.printf("LCD at 0x%02X\n", addr);
  } else Serial.println("No LCD found (optional)");

  lights(true, true, true); delay(200); lights(false, false, false);
  lcdStatus("Ready", "Connect the app");
  setupBle();
  Serial.println("FreshBelt ready. Advertising as " + String(BLE_NAME) + ". Type RUN, STOP, R|1|fresh|90|Apple ...");
}

void loop() {
  if (phoneConnected != wasConnected) {
    wasConnected = phoneConnected;
    digitalWrite(PIN_STATUS_LED, phoneConnected ? HIGH : LOW);
    if (!phoneConnected) {
      // Without the app nothing can be scanned, so stop the belt for safety.
      if (phase != STOPPED) stopAll("App disconnected");
      delay(300);
      restartAdvertising();
    } else {
      lcdStatus("App connected", "");
    }
  }

  String pending;
  portENTER_CRITICAL(&rxMux);
  int nl = rxBuffer.lastIndexOf('\n');
  if (nl >= 0) { pending = rxBuffer.substring(0, nl + 1); rxBuffer.remove(0, nl + 1); }
  portEXIT_CRITICAL(&rxMux);
  int start = 0;
  while (start < (int)pending.length()) {
    int end = pending.indexOf('\n', start);
    if (end < 0) end = pending.length();
    handleLine(pending.substring(start, end));
    start = end + 1;
  }

  while (Serial.available()) {
    char c = Serial.read();
    if (c == '\n' || c == '\r') { handleLine(serialLine); serialLine = ""; }
    else if (serialLine.length() < 200) serialLine += c;
  }

  stopPressed();
  checkStartButton();
  updateBelt();
  updateCards();
  updateServo();
  updateBeep();
  delay(5);
}

# FreshScan: food freshness index

A web app that tells you if food is **Fresh**, **Eat soon** or **Spoiled** from a photo, with a **freshness index from 0 to 100**. It works with the camera on any phone, laptop or tablet, or with an uploaded photo. You teach it yourself with photos of your own food.

| Part | What it does |
|---|---|
| `index.html`, `styles.css`, `js/` | **Frontend** (no build step). `js/knn.js` is the classifier, `js/data.js` saves data, `js/app.js` is the app, `js/belt.js` is the conveyor panel, `js/demo.js` is the pretend conveyor |
| `model/` | MobileNet v2 image model, full size (alpha 1.0, 9 MB), from Google's Teachable Machine. Loads once, then the browser caches it |
| `vendor/tf.min.js` | TensorFlow.js 4.22.0, runs the model in the browser |
| `fonts/`, `img/` | Poppins font and the food illustrations |
| `api/` | **Backend**: Vercel functions that store the trained model and the scan history in Redis |
| `firmware/FreshBelt_ESP32/` | **ESP32 conveyor**: gear-motor belt, scan, servo and end stages, Bluetooth, MG996R pusher arm, STOP button |
| `tests/` | `npm test` runs 27 classifier, conveyor demo and API tests. `npm run dev` runs the whole site locally |

## How it works

1. **Train (admin)**: pick a label (Fresh, Spoiled, Not food, or your own such as "Banana – eat soon"), then tap **Capture**, **Burst ×10** or **Upload photos**. Each photo goes through MobileNet in the browser and becomes a list of 1,280 numbers that describe what it looks like. Only those numbers and a small thumbnail are saved, not the full photo.
2. **Check food**: tap **Turn on camera** or upload a photo, then tap **Check food**. The app finds the most similar training photos and votes. Fresh counts as 100, Eat soon as 50 and Spoiled as 0, so the freshness index is the weighted average. 70 and up is Fresh, 40 to 69 is Eat soon, and below 40 is Spoiled. Nothing is scanned until you tap the button (the running conveyor in automatic mode is the exception: it scans each card by itself).
3. If the photo looks unlike anything it was taught, it says **Not sure** instead of guessing. Photos that match **Not food** (empty table, hands) get no index.
4. **Test accuracy** leaves each training photo out in turn and checks whether the app still gets it right. A table shows which labels get mixed up (red cells), so you know where to add photos.

### Built-in accuracy boosts
- **Automatic variations:** every training photo is also learned flipped, zoomed in, brighter and darker (5 versions per photo). Only the original's thumbnail is shown, and deleting a photo deletes its variations.
- **Several views per check:** a camera check looks at 3 frames plus a zoomed centre crop of each; an uploaded photo is checked as-is, flipped and zoomed. The views are averaged, so one blurry frame can't flip the result.
- **Wrong? It's actually…:** under each result the admin can tap the right label, and that photo is learned straight away.

Everything runs on the device. No photo is sent to any AI service.

### Tips for good results
- 30 to 50 photos per label, with different angles, distances, light and backgrounds.
- Put the same kinds of food in both Fresh and Spoiled, so the app learns what spoilage looks like rather than which food it is.
- Fill the **Not food** label with photos of the empty table, hands and the room.
- For more detail, make per-food labels, for example "Banana – fresh", "Banana – eat soon" and "Banana – spoiled".

> It judges what the camera can see: colour, mould and texture. It can't smell or test for germs, so it's a learning and demo tool, not a food safety test.


## Conveyor belt (ESP32 + Bluetooth)

Food cards (printed food photos on stiff tiles) ride a belt in three stages:

1. **Scan:** the belt stops with the card under the camera at the start, and the app scans it.
2. **Servo, half way along:** if the food is **spoiled**, the servo arm closes across the belt by itself, the card is pushed off into the **tray underneath**, and the arm goes back to its default angle. For anything else the arm doesn't move.
3. **End:** **Fresh / Eat soon** cards ride on and fall into the **good box**. Cards that were not recognised also end up here, so check those by hand.

The app shows all this live: the belt runs when the real one does, cards ride along it, and a "Good food" or "Spoiled food" message pops up after each scan and disappears again.

**Belt motor:** *Automatic* stops for every scan and moves on by itself. *Manual* lets you switch the motor on and off; put a card under the camera and tap **Check food**, and the servo still reacts by itself. In automatic mode this also works while the belt is stopped. The motor is a 60 RPM gear motor, run at **40 RPM** by default. The slider goes from 15 to 60 RPM with 40 marked as the safe speed.
The **STOP** button on the box, the **STOP** button in the app and the **Esc** key all stop the belt at once. The belt also stops by itself if the app disconnects.

### Parts
ESP32 DevKit V1, L298N motor driver, 1 or 2 DC gear motors, 60 RPM (for another speed change `MOTOR_MAX_RPM` in the sketch), MG996R servo + a flat paddle, battery pack, 2 buck converters (LM2596 / XL4015), a STOP push button (a START button is optional), an IR obstacle sensor (optional, FC-51), green/yellow/red LEDs with 220 Ω resistors, an active buzzer, and a 20x4 I2C LCD (optional).

### Wiring

| From | To | Notes |
|---|---|---|
| Battery + | L298N **12V** terminal and both buck converter IN+ | Pick the battery to match the motors: 2S Li-ion (7.4 V) for 6 V BO motors, 3S (11.1 V) or 12 V for 12 V motors. Add a switch and a fuse |
| Battery − | L298N GND, both buck IN−, **ESP32 GND** | **All grounds must be joined** |
| Buck 1 OUT (set to **5.0 V**) | ESP32 **VIN**, LCD VCC, IR sensor VCC | Logic supply |
| Buck 2 OUT (set to **6.0 V**, 3 A or more) | MG996R red wire | The MG996R pulls up to 2.5 A when it pushes. Put a **1000 µF** capacitor across it |
| MG996R brown wire | GND | |
| MG996R orange (signal) | GPIO **13** | |
| L298N ENA / IN1 / IN2 | GPIO **25** / **26** / **27** | Remove the ENA jumper. Motor 1 to OUT1/OUT2 |
| L298N ENB / IN3 / IN4 | GPIO **32** / **14** / **33** | Second gear motor (if you use one) to OUT3/OUT4. Remove the ENB jumper |
| STOP button | GPIO **15** and GND | Normally-open push button (internal pull-up is used). A latching mushroom e-stop works too |
| START button (optional) | GPIO **5** and GND | |
| IR sensor OUT | GPIO **34** | Only for sensor mode. Put it beside the belt, level with the camera |
| Green / yellow / red LED | GPIO **18** / **19** / **23** (each through 220 Ω) | Fresh / eat soon / spoiled |
| Buzzer + | GPIO **4** | Active buzzer |
| LCD SDA / SCL | GPIO **21** / **22** | The address (0x27 or 0x3F) is found automatically |

If the belt runs backwards, swap the motor wires or set `MOTOR_REVERSED = true`.

### Flash the ESP32
1. Arduino IDE 2: add `https://espressif.github.io/arduino-esp32/package_esp32_index.json` under **File > Preferences > Additional boards manager URLs**, then install **esp32 by Espressif Systems** from Boards Manager.
2. Library Manager: install **LiquidCrystal I2C** (by Frank de Brabander).
3. Open `firmware/FreshBelt_ESP32/FreshBelt_ESP32.ino`, choose **ESP32 Dev Module** and your COM port, then **Upload**.
4. Serial Monitor at 115200 baud: type `RUN`, `STOP`, `TSORT` (test the arm), or `R|1|spoiled|10|Test` to try it without the app.

### Use it
1. Mount the phone or laptop camera above the stop point, looking straight down, with even light.
2. Open the app in **Chrome** (Android or laptop). On iPhone, use the **Bluefy** browser, because Safari has no Bluetooth.
3. Under **Check food > Conveyor belt**, tap **Connect conveyor** and pick **FreshBelt**.
4. Tap **Start belt** (it turns the camera on). The belt moves, stops, scans, sorts and moves on by itself.
5. Under **Conveyor settings** you can set timer or IR-sensor stops, the move time, the wait before scanning, the servo start and stop angles, and **Nudge belt**. Then tap **Save to ESP32**, and the ESP32 remembers them. Motor mode and speed are saved as soon as you change them.

### Good to know
- **Try demo** runs the whole panel without an ESP32, using sample cards (or your camera, if it is on and the app is trained). Demo results have their own summary.
- **Voice** (in the Result box) says the result after each scan.
- **Session summary** counts the sorted cards. Download it as a CSV file or reset it. It is cleared when the page is reloaded.
- **Empty belt:** the belt still stops, but if the scan says **Not food** it moves on at once and nothing is counted. This needs a **Not food** label taught with photos of the empty belt. To avoid the stop altogether, fit the IR sensor and choose **IR sensor**.
- **STOP during a scan:** the same card is scanned again when you start the belt.

### Hardware test
Tests the gear motor and the servo without scanning. Take all cards off the belt and keep hands clear of the arm.
- **In the app:** **Conveyor settings > Hardware test**. Test the **gear motor** forward or backward (10 seconds), the **servo** (start angle, stop angle, back), or **both** one after the other. **Stop test** or any STOP ends it.
- **Without Bluetooth:** in the Serial Monitor (115200 baud, line ending **New Line**) type `TMOTOR|F|10000` or `TMOTOR|B|10000` (forward / backward, time in ms), or `TSORT` for the servo. `RPM|40` sets the speed, `SA|0|90` sets the servo angles and `STOP` stops everything.
At 40 RPM the motor shaft should make about 6 to 7 turns in 10 seconds. If forward runs the belt the wrong way, swap the two motor wires or set `MOTOR_REVERSED = true`.

### Set the servo timing (do this once)
There is no sensor at the servo, so the ESP32 works out where a card is from motor speed and time.
1. Set the speed you will use (40 RPM is the safe speed). Under **Conveyor settings > Timing setup**, tap **Start timing setup**.
2. Put a card under the camera and tap **Card leaves the camera** (the belt starts), then tap **Card is at the servo** when it gets there. The app saves the travel time.
3. The servo closes right after a spoiled scan and stays closed until the card is in the tray. In seconds of belt movement that is (travel time + keep closed time) x 30 / RPM, so it is longer at low speed and shorter at high speed. The app shows it under the speed slider. If the belt is stopped, the servo waits.
4. **Keep servo closed after card arrives** must be long enough for the card to fall into the tray.
5. Keep cards further apart than that closing time, so the arm is open again before the next good card arrives.

All travel times are given as if the belt ran at 30 RPM, and are rescaled when you change the speed. Motors aren't perfectly linear, so check the timing again after a big speed change.

Tip: teach the app with photos taken **on the belt, under the same camera and light**. That is the single biggest accuracy win.

### Keeping tokens on the belt
Use flat, heavy tokens (a laminated print on 3 mm MDF, acrylic or a 3D-printed tile), a grippy belt (rubber, EVA foam or canvas), low side rails with a gap at the servo arm, above the spoiled tray, and optional cleats one token apart. Run at 40 RPM or slower. The firmware ramps the belt up and down gently.

## Put it on GitHub

Create a new repository and upload **everything in this folder**, keeping the folders (**Add file > Upload files**, drag all files and folders in, **Commit changes**).

## Deploy on Vercel

1. vercel.com > **Add New > Project**, pick the repository, **Import**. Framework Preset: **Other**. No build command. **Deploy**.
2. **Share the trained model across all devices** (recommended): in the project, go to **Storage > Create Database > Upstash for Redis** (the free plan is enough) and connect it. Vercel adds `KV_REST_API_URL` and `KV_REST_API_TOKEN` for you.
3. **Settings > Environment Variables**: add `ADMIN_PIN` with a PIN of your choice. Then only people with the PIN can train or see the scan history. Anyone with the link can still check food.
4. **Deployments > Redeploy**.

Without a database the app still works fully, but the training stays in that one browser. The chip at the top right shows **Model saved online** or **Saved on this device**. Use **Backup > Download backup** to move a trained model between devices or projects.

The camera needs https, which Vercel gives you. On iPhone it works in Safari and Chrome.

## Run locally

```
npm test          # 27 tests
npm run dev       # http://localhost:8080 with an in-memory database
```
Camera access works on `localhost` too.

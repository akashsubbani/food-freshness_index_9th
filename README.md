# FreshScan: food freshness index

A web app that tells you if food is **Fresh**, **Eat soon** or **Spoiled** from a photo, with a **freshness index from 0 to 100**. It works with the camera on any phone, laptop or tablet, or with an uploaded photo. You teach it yourself with photos of your own food.

| Part | What it does |
|---|---|
| `index.html`, `styles.css`, `js/` | **Frontend** (no build step). `js/knn.js` is the classifier, `js/data.js` saves data, `js/app.js` is the app, `js/belt.js` is the conveyor panel, `js/demo.js` is the pretend conveyor |
| `model/` | MobileNet v2 image model, full size (alpha 1.0, 9 MB), from Google's Teachable Machine. Loads once, then the browser caches it |
| `vendor/tf.min.js` | TensorFlow.js 4.22.0, runs the model in the browser |
| `fonts/`, `img/` | Poppins font and the food illustrations |
| `api/` | **Backend**: Vercel functions that store the trained model and the scan history in Redis |
| `firmware/FreshBelt_ESP32/` | **ESP32 conveyor**: gear-motor belt, servo and end stages, Bluetooth, MG996R pusher arm, STOP button |
| `tests/` | `npm test` runs 30 classifier, conveyor demo and API tests. `npm run dev` runs the whole site locally |

## How it works

1. **Train (admin)**: pick a label (Fresh, Spoiled, Not food, or your own such as "Banana – eat soon"), then tap **Capture**, **Burst ×10** or **Upload photos**. Each photo goes through MobileNet in the browser and becomes a list of 1,280 numbers that describe what it looks like. Only those numbers and a small thumbnail are saved, not the full photo.
2. **Check food**: tap **Turn on camera** or upload a photo, then tap **Check food**. The app finds the most similar training photos and votes. Fresh counts as 100, Eat soon as 50 and Spoiled as 0, so the freshness index is the weighted average. 70 and up is Fresh, 40 to 69 is Eat soon, and below 40 is Spoiled. Nothing is scanned until you tap the button, and one tap is one scan. It works the same for the camera and for uploaded photos.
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

1. **Scan:** put the card under the camera at the start (or upload a photo of it) and tap **Check food**. One tap is one scan.
2. **Servo, half way along:** if the food is **spoiled**, the servo arm closes across the belt by itself, the card is pushed off into the **tray underneath**, and the arm goes back to its default angle. For anything else the arm doesn't move.
3. **End:** **Fresh / Eat soon** cards ride on and fall into the **good box**. Cards that were not recognised also end up here, so check those by hand.

The app shows all this live: the belt runs when the real one does, cards ride along it, and a "Good food" or "Spoiled food" message pops up after each scan and disappears again.

**Belt motor:** it starts by itself when **Check food** finds food (Fresh, Eat soon or Spoiled) and stops after the **conveyor rotation time**, 15 seconds by default. If a card has not passed the servo by then, the belt runs until it has. **Motor on** keeps the belt running until **Motor off**. The motor is a 60 RPM gear motor and runs at 60 RPM by default, which is the safe speed; the slider goes from 15 to 60. Nothing is ever scanned by itself.

**Servo closed time** is how long the arm stays closed for spoiled food, 5 seconds by default. **Motor direction** (Forward or Backward) sets which way the belt turns after a check. Pick the one that carries cards from the camera to the servo. It can be changed while the motor is off, and take cards off the belt first.

The direction and both times are in the conveyor box and are saved to the ESP32 as soon as you change them.

The **STOP** button on the box, **Motor off** in the app and the **Esc** key all stop the belt at once. The belt also stops if the app disconnects.

### Parts
ESP32 DevKit V1, L298N motor driver, 1 or 2 DC gear motors, 60 RPM (for another speed change `MOTOR_MAX_RPM` in the sketch), MG996R servo + a flat paddle, battery pack, 2 buck converters (LM2596 / XL4015), a STOP push button (a START button is optional), green/yellow/red LEDs with 220 Ω resistors, an active buzzer, and a 20x4 I2C LCD (optional).

### Wiring

| From | To | Notes |
|---|---|---|
| Battery + | L298N **12V** terminal and both buck converter IN+ | Pick the battery to match the motors: 2S Li-ion (7.4 V) for 6 V BO motors, 3S (11.1 V) or 12 V for 12 V motors. Add a switch and a fuse |
| Battery − | L298N GND, both buck IN−, **ESP32 GND** | **All grounds must be joined** |
| Buck 1 OUT (set to **5.0 V**) | ESP32 **VIN**, LCD VCC | Logic supply |
| Buck 2 OUT (set to **6.0 V**, 3 A or more) | MG996R red wire | The MG996R pulls up to 2.5 A when it pushes. Put a **1000 µF** capacitor across it |
| MG996R brown wire | GND | |
| MG996R orange (signal) | GPIO **13** | |
| L298N ENA / IN1 / IN2 | GPIO **25** / **26** / **27** | Remove the ENA jumper. Motor 1 to OUT1/OUT2 |
| L298N ENB / IN3 / IN4 | GPIO **32** / **14** / **33** | Second gear motor (if you use one) to OUT3/OUT4. Remove the ENB jumper |
| STOP button | GPIO **15** and GND | Normally-open push button (internal pull-up is used). A latching mushroom e-stop works too |
| START button (optional) | GPIO **5** and GND | |
| Green / yellow / red LED | GPIO **18** / **19** / **23** (each through 220 Ω) | Fresh / eat soon / spoiled |
| Buzzer + | GPIO **4** | Active buzzer |
| LCD SDA / SCL | GPIO **21** / **22** | The address (0x27 or 0x3F) is found automatically |

If the belt runs backwards, change **Motor direction** in the app.

### Flash the ESP32
1. Arduino IDE 2: add `https://espressif.github.io/arduino-esp32/package_esp32_index.json` under **File > Preferences > Additional boards manager URLs**, then install **esp32 by Espressif Systems** from Boards Manager.
2. Library Manager: install **LiquidCrystal I2C** (by Frank de Brabander).
3. Open `firmware/FreshBelt_ESP32/FreshBelt_ESP32.ino`, choose **ESP32 Dev Module** and your COM port, then **Upload**.
4. Serial Monitor at 115200 baud: type `RUN`, `STOP`, `TSORT` (test the arm), or `R|spoiled|10|Test` to try it without the app.

### Use it
1. Mount the phone or laptop camera above the start of the belt, looking straight down, with even light.
2. Open the app in **Chrome** (Android or laptop). On iPhone, use the **Bluefy** browser, because Safari has no Bluetooth.
3. Under **Check food > Conveyor belt**, tap **Connect conveyor** and pick **FreshBelt**.
4. Put a card under the camera and tap **Check food**. If it finds food, the belt starts by itself. Spoiled food is pushed into the tray, the rest rides to the end, and the belt stops, ready for the next card.
5. An uploaded photo works the same way: tap **Check food**, and the servo reacts to that result for the card at the start of the belt.
6. Under **Conveyor settings** you can set the travel time, the servo start and stop angles, and **Nudge belt**. Then tap **Save to ESP32**, and the ESP32 remembers them. The motor speed is saved as soon as you change it.

### Good to know
- **Try demo** runs the whole panel without an ESP32, with **Scan a sample card**, your camera or an uploaded photo. Demo results have their own summary.
- **Voice** (in the Result box) says the result after each scan.
- **Session summary** counts the sorted cards. Download it as a CSV file or reset it. It is cleared when the page is reloaded.
- **Checked the wrong picture?** Check again before the belt moves, and the new result replaces the old one. If the scan says **Not food**, nothing is sorted or counted.
- **After updating:** the app and the sketch must match. This app needs sketch **3.3** or newer.

### Hardware test
Tests the gear motor and the servo without scanning. Take all cards off the belt and keep hands clear of the arm.
- **In the app:** **Conveyor settings > Hardware test**. Test the **gear motor** forward or backward (10 seconds), the **servo** (start angle, stop angle, back), or **both** one after the other. **Stop test** or any STOP ends it.
- **Without Bluetooth:** in the Serial Monitor (115200 baud, line ending **New Line**) type `TMOTOR|F|10000` or `TMOTOR|B|10000` (forward / backward, time in ms), or `TSORT` for the servo. `RPM|60` sets the speed, `SA|0|90` sets the servo angles and `STOP` stops everything.
At 60 RPM the motor shaft should make about 10 turns in 10 seconds. If forward runs the belt the wrong way, set **Motor direction** to Backward.

### Set the servo timing (do this once)
There is no sensor at the servo, so the ESP32 works out where a card is from motor speed and time.
1. Set the speed you will use. Under **Conveyor settings > Timing setup**, tap **Start timing setup**.
2. Put a card under the camera and tap **Card leaves the camera** (the belt starts), then tap **Card is at the servo** when it gets there. The app saves the travel time.
3. The servo closes right after a spoiled scan and stays closed until the card is in the tray. You set that time in seconds with **Servo closed time**. If you change the motor speed it is worked out again: longer at low speed, shorter at high speed. If the belt is stopped, the servo waits.
4. Raise **Servo closed time** if the arm opens before the card has fallen into the tray.
5. Keep cards further apart than that closing time, so the arm is open again before the next good card arrives.

The travel time is given as if the belt ran at 30 RPM, and is rescaled when you change the speed. Motors aren't perfectly linear, so check the timing again after a big speed change.

Tip: teach the app with photos taken **on the belt, under the same camera and light**. That is the single biggest accuracy win.

### Keeping tokens on the belt
Use flat, heavy tokens (a laminated print on 3 mm MDF, acrylic or a 3D-printed tile), a grippy belt (rubber, EVA foam or canvas), low side rails with a gap at the servo arm, above the spoiled tray, and optional cleats one token apart. If cards slip, lower the motor speed. The firmware ramps the belt up and down gently.

## Put it on GitHub

Create a new repository and upload **everything in this folder**, keeping the folders (**Add file > Upload files**, drag all files and folders in, **Commit changes**).

## Deploy on Vercel

1. vercel.com > **Add New > Project**, pick the repository, **Import**. Framework Preset: **Other**. No build command. **Deploy**.
2. **Share the trained model across all devices** (recommended): in the project, go to **Storage > Create Database > Upstash for Redis** (the free plan is enough) and connect it. Vercel adds `KV_REST_API_URL` and `KV_REST_API_TOKEN` for you.
3. **Settings > Environment Variables**: add `ADMIN_PIN` with a PIN of your choice. Then only people with the PIN can train or see the scan history. Anyone with the link can still check food. **Clear history** under Check food clears only the checks kept on that device; under Train it clears the whole shared history.
4. **Deployments > Redeploy**.

Without a database the app still works fully, but the training stays in that one browser. The chip at the top right shows **Model saved online** or **Saved on this device**. Use **Backup > Download backup** to move a trained model between devices or projects.

The camera needs https, which Vercel gives you. On iPhone it works in Safari and Chrome.

## Run locally

```
npm test          # 30 tests
npm run dev       # http://localhost:8080 with an in-memory database
```
Camera access works on `localhost` too.

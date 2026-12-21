# FreshScan: food freshness index

A web app that tells you if food is **Fresh**, **Eat soon** or **Spoiled** from a photo, with a **freshness index from 0 to 100**. It works with the camera on any phone, laptop or tablet, or with an uploaded photo. You teach it yourself with photos of your own food.

| Part | What it does |
|---|---|
| `index.html`, `styles.css`, `js/` | **Frontend** (no build step). `js/knn.js` is the classifier, `js/data.js` saves data, `js/app.js` is the app |
| `model/` | MobileNet v2 image model, full size (alpha 1.0, 9 MB), from Google's Teachable Machine. Loads once, then the browser caches it |
| `vendor/tf.min.js` | TensorFlow.js 4.22.0, runs the model in the browser |
| `fonts/`, `img/` | Poppins font and the food illustrations |
| `api/` | **Backend**: Vercel functions that store the trained model and the scan history in Redis |
| `tests/` | `npm test` runs 20 classifier and API tests. `npm run dev` runs the whole site locally |

## How it works

1. **Train (admin)**: pick a label (Fresh, Spoiled, Not food, or your own such as "Banana – eat soon"), then tap **Capture**, **Burst ×10** or **Upload photos**. Each photo goes through MobileNet in the browser and becomes a list of 1,280 numbers that describe what it looks like. Only those numbers and a small thumbnail are saved, not the full photo.
2. **Check food**: point the camera or upload a photo, tap **Check freshness**. The app finds the most similar training photos and votes. Fresh counts as 100, Eat soon as 50 and Spoiled as 0, so the freshness index is the weighted average. 70 and up is Fresh, 40 to 69 is Eat soon, and below 40 is Spoiled. **Live check** keeps checking while the camera runs.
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
npm test          # 20 tests
npm run dev       # http://localhost:8080 with an in-memory database
```
Camera access works on `localhost` too.

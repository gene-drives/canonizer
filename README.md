# Canonizer (prototype)

Record a voice clip, pick someone, send it. They get a notification, tap "Sing on it", and the clip plays while their mic records, so their voice is layered on top. The layered result goes back to the sender (or anyone else), who can add another voice, and so on. Each clip remembers every voice in the chain.

## Put it online (Render, free)

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/gene-drives/canonizer)

`render.yaml` sets everything up, including a secret for the push keys. On the free plan the server sleeps after 15 minutes without visitors (the first visit after that takes about a minute), and **clips and names are wiped whenever it sleeps or restarts**, because free servers have no lasting storage. A paid plan with a disk, or a small database, fixes that.

## Run it

Needs Node 18+. No `npm install`, there are no dependencies.

    node server.js            # http://localhost:3000

Open it in two browser windows (or a normal and a private window), log in with two different names, and send clips back and forth.

### On phones

Browsers only allow the microphone on `https://` or `localhost`. To try it on real phones, put a tunnel in front of the server, for example:

    npx cloudflared tunnel --url http://localhost:3000

and open the https link it prints on each phone, then tap "Turn on notifications".

- **Android (Chrome):** works straight from the browser. Adding it to the Home Screen makes it feel like an app.
- **iPhone (iOS 16.4+):** open the link in Safari, tap Share, then "Add to Home Screen", open Canonizer from the Home Screen, and turn notifications on there. Safari tabs can't receive push.

Note: a quick tunnel gives a new link each time it starts, and push subscriptions are tied to the link, so everyone has to reopen the app and turn notifications on again after the link changes. A fixed domain avoids that.

### Push notification settings

The server makes its own push keys on first start and keeps them in `data/vapid.json`. Keep that file: if it's deleted, every phone must turn notifications on again. Apple wants a real contact address in the keys, so set one when you run it:

    VAPID_SUBJECT=mailto:you@yourdomain.com node server.js

## How it works

- `server.js`: tiny relay. Users (name only, no passwords), clip uploads (WAV) stored in `data/`, and a live event stream (Server-Sent Events) that pushes "new clip" and "who's online" to each open app.
- `public/app.js`: recording, overdub and mixing in the browser with the Web Audio API.
  - Mic samples are captured with an AudioWorklet and stamped with the exact audio-clock frame, so the overdub lines up with playback to the sample, apart from hardware latency.
  - Hardware latency is estimated from the browser (output + input latency) and subtracted. The "Sync" slider on the review screen fixes whatever is left.
  - Mixing and WAV encoding happen on the phone; the server just stores files.
- `public/sw.js`: service worker so the app is installable, shows push notifications, and opens straight to the clip when one is tapped.
- Push: when a clip is sent, the server pings each of the recipient's phones through their browser's push service (Web Push with VAPID keys, signed with Node's built-in crypto). The ping carries no data; the phone asks the server which clip arrived and shows "Ana sent you a clip". If push isn't available, the open app still pops up a notification from a background tab.

## Known limits (next steps)

- No accounts or contacts: anyone who joins the same server shows up in everyone's list.
- WAV files are uncompressed (~5 MB per minute).
- Each new layer is mixed into one file, so earlier voices can't be rebalanced later.

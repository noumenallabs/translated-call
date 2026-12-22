# Translated Call bridge (Chrome extension)

Runs the call in **WhatsApp Web in Chrome** instead of WhatsApp for Windows, so the store laptop
needs **no virtual audio cables (VB-CABLE), drivers or licences**.

What it does, only on `web.whatsapp.com`:

- **Mic swap.** When WhatsApp Web asks for the microphone, it gets a track that carries only the
  interpreter's translated voice and chime. The owner's own voice never reaches the call. The camera is untouched.
- **Shopper tap.** The shopper's voice from the call is resampled to 16 kHz and sent to the interpreter page.
- **Ducking.** WhatsApp Web still plays the shopper into the owner's headset; the interpreter lowers it to 30% while a translation plays.

The owner's mic and headset are whatever is plugged in. If nothing is chosen, the page uses the most recently
plugged-in mic, or the system default, and switches if a headset is plugged in or out during a call.

Nothing is stored. Audio only moves between the WhatsApp Web tab and the interpreter tab in the same Chrome.

## Install (once per laptop)

1. Open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked**, and pick this `extension/` folder.
2. The interpreter page must be opened from `http://localhost` or `http://127.0.0.1` (run `npm start` on the laptop).
   If the gateway runs on Cloud Run instead, add its exact origin (for example `https://tc-gateway-xxxx.a.run.app/*`)
   to the `console-relay.js` entry under `content_scripts` in `manifest.json`, then reload the extension.
   Don't use a wildcard such as `https://*.run.app/*`: any page on that domain could then send audio into the call.
3. In the same Chrome, open `https://web.whatsapp.com` and sign in with the store's WhatsApp.
   If WhatsApp Web was already open, reload it after loading the extension.

## Each call

1. Open the interpreter page and run the self-test. Steps 1–2 now check "extension connected" and "WhatsApp Web tab open".
2. Start the interpreter, then start the video call **from WhatsApp Web**.
3. Allow the camera and mic when Chrome asks. WhatsApp shows the mic as "MediaStreamAudioDestinationNode"; that is expected.

## Check on the first real call

This has been tested against a stand-in WebRTC call page, not real WhatsApp Web. On the first real call, confirm:

- [ ] The phone hears the greeting in their language and **does not** hear the owner's own voice.
- [ ] The interpreter page's shopper level meter moves when the phone speaks, and her lines get translated.
- [ ] The shopper's voice in the headset drops while a translation plays.
- [ ] The same works with the WhatsApp **Business** account the store uses.

If WhatsApp Web changes how it sets up calls, the hooks in `whatsapp-main.js` may stop working.
The self-test then still shows the WhatsApp tab as open, but the meter stays flat during the call.

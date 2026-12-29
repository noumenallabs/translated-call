# Call translation for WhatsApp Web

Experimental: for `npm run start:engines`, see the [two-engine desktop decisions](../docs/adr/README.md). This mode offers Economy with local recognition and translation plus Sarvam voice, and Premium with Gemini Live 1. Its provider and spending policies differ from the original deployment.

A small Chrome extension. When you are on a call in WhatsApp Web, it shows a popup on the call and translates both ways.
It works together with a program on the same computer, which has to be running.

## Set it up (once)

You need a Windows, Mac or Linux computer with Google Chrome, a headset, and a Sarvam account.

1. **Install Node.js** from [nodejs.org](https://nodejs.org), version 22.18 or newer. Download this project and unzip it.
2. **Add your key.** In the project folder, make a copy of the file `.env.example` and name it `.env`. Open it in a text editor and
   paste your Sarvam key after `SARVAM_API_KEY=`. Windows may name the copy `.env.txt` without showing it: in the folder's View menu,
   turn on **File name extensions** and take the `.txt` off. In the Sarvam dashboard, set data retention to "No retention (0 days)".
3. **Start the program.** Open a terminal in the project folder. The first time, type `npm ci`. Then type `npm start`.
   It says "Call translation is running". Leave that window open while you make calls.
   If Windows says that running scripts is disabled, type `npm.cmd ci` and `npm.cmd start` instead.
4. **Add the extension.** In Chrome, open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked** and choose this
   `extension` folder.
5. Open `https://web.whatsapp.com`, or reload it if it was already open.

Each day after that, you only need step 3 (`npm start`).

### Getting a new version

1. Stop the program (close its window) and keep a copy of your `.env` file.
2. Unzip the new version and put your `.env` in it. Type `npm ci`, then `npm start`.
3. In `chrome://extensions`, click the extension's reload button. If the folder has moved, remove the extension and load it from the
   new folder. Then reload WhatsApp Web, and check the languages in the popup.

Always update both together: the popup says **Update the translator** when the program is older than the extension.

With both keys in `.env`, Sarvam translates and Gemini is the popup's backup translator. To turn Gemini off and
refuse mock voices, type `npm run start:sarvam` instead.

### Using Gemini instead of Sarvam

To try it with only a Gemini key (from [Google AI Studio](https://aistudio.google.com/apikey)), put it after `GEMINI_API_KEY=` and
leave `SARVAM_API_KEY=` empty. Gemini then translates. Odia is not available. On Google's free tier, Google may use the call audio
to improve its products, so use it for your own test calls only. Nothing tells the other person, so tell them yourself.
The customer hears each of your lines after you finish it. Numbers are not checked, so send prices in the chat too.

## Try it with a spare number first

WhatsApp doesn't know about this extension and hasn't approved it. Its terms restrict software that changes how WhatsApp works, so it
could limit or block the number you use. Start with a spare number, not the shop's main one, and call a friend.
On that first call, check that:

- your friend hears only the translated voice, not your own voice;
- you hear your friend's words in your language;
- switching off gives a normal call.

## On a call

The popup appears by itself.

- **The card:** before you switch on, it says which language the customer speaks, so you can check it. Under it, one line says
  what is happening: listening, who is speaking, or what is wrong.
- **Languages:** click them to choose what the customer speaks (Hindi, Tamil, Kannada, Malayalam, Marathi, Bengali, Gujarati,
  Punjabi or Odia), what you speak (English or Telugu) and **Your voice** (Female or Male), in which the customer hears you.
  It remembers your choices. If you can, choose before the customer answers.
- **CC:** shows or hides the last few lines of what was said.
- **Arrows:** open the whole conversation down the side. It is not saved, and is cleared when translation goes off.
- **Switch:** turns translation off and on. When it is off, it is a normal call and nothing is sent anywhere.

**Every call starts with translation off.** Switch it on in the popup for a customer. Calls with family or suppliers stay normal calls,
and nothing from them is sent anywhere.

When you switch it on, both sides are translated straight away; there is no spoken greeting (removed 24 Dec 2026). Tell the customer
yourself that the call is translated. Speak in short sentences.
If the popup says **Can't hear your microphone**, your voice isn't reaching the call: pick another microphone (Bluetooth earbuds
often come through nearly silent), or check that it isn't muted in Windows.

## The two translators

Sarvam translates. It needs `SARVAM_API_KEY=` in `.env`; then stop the translator and start it again. Sarvam charges by use:
about ₹1.50 to ₹2.50 a minute of a call (an estimate from its price list, 28 Dec 2026). New accounts get ₹100 free. Odia has not
been tried on a real call.

With a Gemini key in `.env` too, the list that opens from the languages offers **Use backup translator**. It puts Gemini on for
that call only, at more than twice the cost. Gemini doesn't do Odia. Removing the extension forgets your choices, so check the
languages after loading it again.

## What the call costs

The popup shows what the call has cost so far, like **₹4.12** or **~$0.041**. Sarvam's part is in rupees and Gemini's in dollars,
as each is billed, before tax. It goes on counting when you change the language or the model, and starts again with the next call.

- **Sarvam** is counted from the sound, words and tokens it is sent, at the prices of your plan. Put the plan in `.env` as
  `SARVAM_PLAN=`: `payg` (pay as you go, the one used when it's empty), `pro`, `growth` or `business`.
- **Gemini** is an estimate, from the counts Google sends, at its paid prices. A key on Google's free tier isn't charged.

Each call's cost is also kept in `metrics/metrics.jsonl` (`costInr`, `costUsd`). The prices are in `src/prices.ts`, as they were on
28 December 2026. Sarvam's price for its chat model is an introductory one, "through the end of 2026". The bill itself is in the
Sarvam dashboard and Google AI Studio.

It also keeps how long each step of a line took. `npm run timings` prints where the wait before the translation goes.
Every request to a service is noted in `metrics/requests.jsonl`, with its outcome and cost, and `npm run costs` adds them up per day.

## If the popup shows a message

| Message | What to do |
|---|---|
| Translator isn't running | Restart the program with the same command you used to start it. The customer hears your own voice until it is back; then translation goes on by itself, unless you have switched it off. |
| Can't hear the customer | Ask if they are there. If they are, switch off and carry on as a normal call. |
| Add your Sarvam key, Check your Sarvam key | Put a working key after `SARVAM_API_KEY=` in `.env`, restart the translator and switch on. |
| Sarvam credit is used up | Add credit in the Sarvam dashboard, then switch on. |
| Gemini failed. Using Sarvam | Nothing to do. The call goes on with Sarvam. |
| Can't hear your microphone | Your microphone gives nothing, or next to nothing. Choose another one in Windows sound settings or WhatsApp's call settings. |
| Your microphone is muted or unavailable, Unmute. The customer has not heard your last words | Unmute in WhatsApp. What was already translated is then played to them. |
| Your internet is slow | Your voice arrives late. Turn off the video, or move closer to the Wi-Fi. |
| Update the translator | The program and the extension are from different versions. See "Getting a new version". |
| Didn't catch that. Say it again | Your last sentence brought no words back. |
| Translation is off. Switch it on | You are back on a call that was being translated. |
| Language not available | The service in use doesn't do that language. Choose another, or switch the backup translator off. |
| Speech service isn't working, Translation isn't working | Translation has switched off. Check the internet connection and your Sarvam credit, then switch on. |
| Can't use this microphone | The customer hears your own voice. Choose another microphone in WhatsApp's call settings. |
| Reconnecting | Wait a few seconds, then say it again. |
| Connection dropped. A line may be lost | The translator was cut off in the middle of a line. Say your last line again, or ask the customer to. |
| Skipped an echo | A voice came back through a microphone and was left out. If someone really said it, ask them to say it another way. |
| Missed that. Ask them again | The customer's last sentence couldn't be translated. |
| Translation stopped, Stopped. Reload the tab later | Reload WhatsApp Web after the call. |

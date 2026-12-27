# Call translation for WhatsApp Web

A small Chrome extension. When you are on a call in WhatsApp Web, it shows a popup on the call and translates both ways.
It works together with a program on the same computer, which has to be running.

## Set it up (once)

You need a Windows, Mac or Linux computer with Google Chrome, a headset, and a Sarvam account.

1. **Install Node.js** from [nodejs.org](https://nodejs.org), version 22.18 or newer. Download this project and unzip it.
2. **Add your key.** In the project folder, make a copy of the file `.env.example` and name it `.env`. Open it in a text editor and
   paste your Sarvam key after `SARVAM_API_KEY=`. In the Sarvam dashboard, set data retention to "No retention (0 days)".
3. **Start the program.** Open a terminal in the project folder. The first time, type `npm install`. Then type `npm start`.
   It says "Call translation is running". Leave that window open while you make calls.
4. **Add the extension.** In Chrome, open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked** and choose this
   `extension` folder.
5. Open `https://web.whatsapp.com`, or reload it if it was already open.

Each day after that, you only need step 3 (`npm start`).

## Try it with a spare number first

WhatsApp doesn't know about this extension and hasn't approved it. Its terms restrict software that changes how WhatsApp works, so it
could limit or block the number you use. Start with a spare number, not the shop's main one, and call a friend.
On that first call, check that:

- your friend hears only the translated voice, not your own voice;
- you hear your friend's words in your language;
- switching off gives a normal call.

## On a call

The popup appears by itself.

- **Moving bars:** they follow the voices on the call.
- **Languages:** click to choose what the customer speaks (Hindi, Tamil, Kannada, Malayalam, Marathi, Bengali, Gujarati, Punjabi or
  Odia) and what you speak (English or Telugu). It remembers your last choice. If you can, choose before the customer answers.
- **Your voice:** in the same list, pick Female or Male. The customer hears your words in that voice.
- **What was said:** the last two lines show above the popup, as heard and as said to the other person. A line that wasn't said is
  yellow. Hide them in the same list. Nothing is kept after the call.
- **Which price did you mean?** "Eighteen five" can be ₹18,500 or ₹1,805. The customer hears nothing until you press the right one, or
  say the line again. After 20 seconds the line is dropped.
- **Switch:** turns translation off and on. When it is off, it is a normal call and nothing is sent anywhere.

**Every call starts with translation off.** Switch it on in the popup for a customer. Calls with family or suppliers stay normal calls,
and nothing from them is sent anywhere.

When you switch it on, both sides are translated straight away; nothing tells the customer that the call is
translated, so say it yourself. Speak in short sentences. Sarvam charges by use: about ₹2 to ₹3 a minute of a call (an estimate from its
price list, 25 Dec 2026).
If the popup says **Can't hear your microphone**, your voice isn't reaching the call: pick another microphone (Bluetooth earbuds
often come through nearly silent), or check that it isn't muted in Windows.

## If the popup shows a message

| Message | What to do |
|---|---|
| Translator isn't running | Type `npm start` in the project folder. The customer hears your own voice until it is back; then translation goes on by itself, unless you have switched it off. |
| Can't hear the customer | Ask if they are there. If they are, switch off and carry on as a normal call. |
| Check your Sarvam key | Put a working key after `SARVAM_API_KEY=` in `.env`, restart the translator and switch on. |
| Sarvam credit is used up | Add credit in the Sarvam dashboard, then switch on. |
| Can't hear your microphone | Your microphone gives next to nothing. Choose another one in Windows sound settings or WhatsApp's call settings. |
| Speech service isn't working, Translation isn't working | Translation has switched off. Check the internet connection and your Sarvam credit, then switch on. |
| Can't use this microphone | The customer hears your own voice. Choose another microphone in WhatsApp's call settings. |
| Reconnecting | Wait a few seconds, then say it again. |
| Use a headset: your mic hears the speaker | Your microphone picks up the customer from the loudspeaker. Those moments are not translated, and yours may be missed too. Put on a headset. |
| Price not clear. Ask them again | The customer's price could be heard in two ways, so you were not told either. |
| Not said. Say the price again | You didn't press a price, or it wasn't clear. The customer heard nothing. |
| Still translating you, Still translating them | This line is slow. Wait: it comes, or you are told that it didn't. |
| Skipped an echo | Our own voice came back through a microphone and was not translated again. |
| Check the number | A price or size may be wrong. Confirm it with the customer. |
| Not translated. Say it again | The customer didn't hear your last sentence. |
| Missed that. Ask them again | The customer's last sentence couldn't be translated. |
| Translation stopped, Stopped. Reload the tab later | Reload WhatsApp Web after the call. |

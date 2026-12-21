# Client questions and answers (Dec 21, 2026)

Open = no firm answer yet; it gets settled in the week-0 to week-3 tests.

1. **Doesn't this break WhatsApp's encryption?** No. Encryption protects the call between devices. The store's laptop is one end of the call, so WhatsApp decrypts it there to play it, as on any phone. We translate the sound after that, on the store's own laptop.
2. **Why Windows, not a phone app?** Android and iPhone don't let one app hear or replace another app's call audio. Windows lets the store choose which speaker and mic WhatsApp uses, so the call can go through the translator.
3. **Is it allowed under WhatsApp's terms?** Partly open (checked Dec 21, 2026). No clause bans translating or routing call audio. The store must use the WhatsApp Business app, because the regular app's terms forbid non-personal use without WhatsApp's approval. The grey area is clause 5(g) of the Business app terms: no "applications that interact with our Business App Services without our prior written consent". Our translator never touches WhatsApp's app, code or data; it is a sound device chosen in Windows, so we read it as not interacting, but WhatsApp could read it more widely and the risk is the store's account. Get a lawyer's view before charging stores. Section 4 also makes the store responsible for notices and consents, which the greeting covers.
4. **Does the shopper install anything?** No. She answers a normal WhatsApp video call on her own phone.
5. **Which languages?** Telugu and Hindi first. Translation covers all 22 scheduled languages; the voice covers 11 (Hindi, English, Bengali, Gujarati, Kannada, Malayalam, Marathi, Odia, Punjabi, Tamil, Telugu).
6. **How long is the pause?** Target about 2 seconds per sentence (half the lines under 2 s, nearly all under 3 s), measured in week 1. A soft chime tells the stylist a reply is coming.
7. **How accurate is it?** Open until tested. The best published speech recognition still gets about 1 Telugu word in 5 wrong, so prices are locked, shown on cards, and the shopper can say "మళ్ళీ చెప్పండి" to hear a line again.
8. **What if a price comes out wrong?** Numbers never go through the translator. They are swapped out first and put back as digits; if one goes missing, the stylist sees "Check number". Price cards go to the chat after the call.
9. **Is the call recorded?** No audio or text is kept, only call stats such as duration and delay. Before the pilot, Sarvam's retention is set to 0 days and the translator must offer zero data retention in writing.
10. **What about the DPDP Act?** The store is the data fiduciary and we are the processor. The greeting tells the shopper a computer voice translates; the pilot pack includes a one-page processing note.
11. **Will the shopper know it's a machine?** Yes. The Telugu greeting says so, and stylists are trained never to present the voice as a person.
12. **What does it cost to run?** About ₹20–25 per 10-minute call plus the translator and GST, and about €10 once for audio-cable licences. Our price to the store is yours to set.
13. **What hardware is needed?** A Windows laptop with WhatsApp for Windows, a wired USB headset for the stylist, and a steady connection.
14. **Can the stylist still show sarees on video?** Yes. Video goes as normal; only the audio is routed. Showing prices on the video itself is a week-1 experiment.
15. **What if the internet drops?** The page reconnects within about 2 seconds and shows "Reconnecting". If a translation fails, the stylist is asked to say it again; the shopper hears nothing wrong.
16. **What about a TV or noise at her home?** Tested with a TV on in week 2. A translated line plays within 1.5 seconds even if noise keeps going.
17. **Can the shopper interrupt?** A Telugu line plays to the end; she can ask to hear it again. The stylist has a "Stop voice" button.
18. **Can several stylists take calls at once?** One laptop handles one call. More calls need more laptops.
19. **Does it work with a WhatsApp Business number?** It has to: the regular app is for personal use only. Use the WhatsApp Business app linked to WhatsApp for Windows; tested in the week-0 wiring test. Don't connect that number to the Business API (coexistence), because WhatsApp for Windows stops working on it. The official Business Calling API doesn't do video yet.
20. **What happens when Meta builds this itself?** Shoppers on supported phones may need us less. Our edge is on the store side: exact prices, cards, setup and languages Meta may not cover. This is the main business risk.
21. **Why not an existing tool like JioTranslate or Transync?** Transync can feed a translated voice into calls but isn't built for shopping or tested on Telugu–Hindi. We try both in week 0 before building.

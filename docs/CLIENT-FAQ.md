# Client questions and answers (updated Dec 22, 2026)

Open = no firm answer yet; it gets settled in the week-0 to week-3 tests.

1. **Doesn't this break WhatsApp's encryption?** No. Encryption protects the call between devices. The store's laptop is one end of the call, so WhatsApp decrypts it there to play it, as on any phone. We translate the sound after that, on the store's own laptop.
2. **Why Windows, not a phone app?** Android and iPhone don't let one app hear or replace another app's call audio. A Chrome extension can do it for calls in WhatsApp Web, so the owner calls from a computer.
3. **Is it allowed under WhatsApp's terms?** Not clearly, and the risk is real (checked Dec 21 and 22, 2026). The extension runs inside WhatsApp Web and changes how its call audio works, without WhatsApp's approval. WhatsApp's terms forbid altering or modifying its services and it can suspend accounts. The regular app is also for personal use only, and clause 5(g) of the Business app terms bars "applications that interact with our Business App Services without our prior written consent". Test with a spare number, and get a lawyer's view before charging stores. Section 4 also makes the store responsible for notices and consents. Nothing tells the customer automatically (see 11), so the owner has to.
4. **Does the shopper install anything?** No. She answers a normal WhatsApp video call on her own phone.
5. **Which languages?** The owner speaks English or Telugu. The customer speaks Hindi, Tamil, Kannada, Malayalam, Marathi, Bengali, Gujarati, Punjabi or Odia. Both are picked in the popup on the call, which remembers the last choice.
6. **How long is the pause?** Target about 2 seconds per sentence (half the lines under 2 s, nearly all under 3 s), measured in week 1.
7. **How accurate is it?** Open until tested. The best published speech recognition still gets about 1 Telugu word in 5 wrong, so prices are locked, and the customer can ask to hear a line again in their own language.
8. **What if a price comes out wrong?** Prices said by the owner, or by a Hindi customer, are swapped out before translation and put back as digits. In the other languages that covers digits; amounts in words are checked afterwards. If a number is missing, changed or added, the line isn't spoken and the owner is asked to say it again.
9. **Is the call recorded?** No audio or text is kept, only call stats such as duration and delay. Before the pilot, Sarvam's retention is set to 0 days and the translator must offer zero data retention in writing.
10. **What about the DPDP Act?** The store is the data fiduciary and we are the processor. Nothing on the call tells the shopper that a computer voice translates or where the audio goes (the spoken greeting was removed on Dec 24, 2026), so the owner must tell them; the pilot pack includes a one-page processing note.
11. **Will the shopper know it's a machine?** Only if the owner says so. The call used to open with a greeting in the customer's language saying a computer voice translates; it was removed on Dec 24, 2026 at the owner's request. Stylists should say it themselves and never present the voice as a person.
12. **What does it cost to run?** About ₹20–25 per 10-minute call plus the translator and GST. Our price to the store is yours to set.
13. **What hardware is needed?** A computer with Google Chrome, a headset for the owner, and a steady connection. A headset matters: without one, the customer's voice can get back into the microphone.
14. **Can the stylist still show sarees on video?** Yes. Video goes as normal; only the audio is changed.
15. **What if the internet drops?** If the translator stops working, the owner's own voice comes back within about 4 to 6 seconds and the popup says so. If one line fails, the owner is asked to say it again.
16. **What about a TV or noise at her home?** Tested with a TV on in week 2. A translated line plays within 1.5 seconds even if noise keeps going.
17. **Can the shopper interrupt?** A translated line plays to the end; the customer can ask to hear it again. The owner can switch translation off at any time.
18. **Can several stylists take calls at once?** One laptop handles one call. More calls need more laptops.
19. **Does it work with a WhatsApp Business number?** It should, because WhatsApp Web is the same page, but it hasn't been tried. Don't connect that number to the Business API (coexistence) without checking that calls in WhatsApp Web still work. The official Business Calling API doesn't do video yet.
20. **What happens when Meta builds this itself?** Shoppers on supported phones may need us less. Our edge is on the store side: exact prices, setup and languages Meta may not cover. This is the main business risk.
21. **Why not an existing tool like JioTranslate or Transync?** Transync can feed a translated voice into calls but isn't built for shopping or tested on Telugu–Hindi. We try both in week 0 before building.

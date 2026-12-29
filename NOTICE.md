# Notice

This project is a browser adaptation of the CABO rules and card artwork from
[Ouckper / -CABO-](https://github.com/Ouckper/-CABO-). The upstream project's
README declares the MIT License. The original repository did not include a
separate LICENSE file at the time of adaptation, so this repository includes
the MIT text and credits Ouckper as the original project and illustration
author.

Changes made for this version:

- Reimplemented the 52-card rules engine in JavaScript for the browser.
- Added an authoritative host-room state machine with individual, filtered
  snapshots for every player, reconnect support and offline autoplay.
- Added encrypted rooms over MQTT-over-WebSocket and a GitHub Pages build.
- Added a memory-only bot policy that can fill a table and play turns automatically.
- Replaced the Pygame client with a responsive Chinese web interface.
- Re-encoded the original card illustrations as WebP for faster loading.

The upstream rules reference is:
[README.md — Ouckper / -CABO-](https://github.com/Ouckper/-CABO-/blob/main/README.md).

Third-party runtime code:

- [MQTT.js](https://github.com/mqttjs/MQTT.js) (MIT) is bundled locally at
  `docs/vendor/mqtt.min.js`.
- [playwright-core](https://github.com/microsoft/playwright) (Apache-2.0) is a
  development-only dependency used for browser tests; it is not shipped in
  the game.

# Hotspot Connectivity — Manual Device Test Script

Date: 2026-10-19. Design: `docs/superpowers/specs/2026-10-19-hotspot-connectivity-design.md`.

Devices: an iPhone (iOS 18, Safari) or Android phone acting as hotspot, and a Linux laptop (Brave) as client. Use the preview build of `feat/hotspot-connectivity`.

## How to read the evidence

- **Details readout:** when the help card appears, click **Details**. It shows the ICE state, the hidden peer addresses, the guesses tried, the number of ICE restarts, and whether a local address was revealed. Copy the readout into the record for any failure.
- **chrome://webrtc-internals (laptop, Brave):** open a new tab and go to `chrome://webrtc-internals`. Find the peer connection for the session. Note the ICE connection state, the selected candidate pair, and each `setLocalDescription` / `setRemoteDescription` event with its timestamp.

## Scenario 1 — iPhone hotspot, laptop opens session first

**Setup:** iPhone Personal Hotspot on. Laptop joins the hotspot Wi‑Fi. Laptop opens the app and starts a session. iPhone is not yet on the app.

**Steps:**
1. On the iPhone, open the app in Safari and scan the laptop's QR code.
2. Watch the avatar state on both devices.
3. On the iPhone, send 5 photos to the laptop. Press send on each and note the time to first progress.
4. On the laptop, send 5 photos to the iPhone. Press send on each and note the time to first progress.

**Pass condition:** Avatar reaches `Connected` within 15 s of the QR scan, with no prompt on either device. Each of the 10 sends shows progress within 2 s of pressing send.

**Record:** Browser versions (iOS Safari, Brave). Pass or fail. Time to `Connected`. Time to first progress for each send. For any failure, the `Details` readout and the webrtc-internals ICE state.

## Scenario 2 — iPhone hotspot, iPhone opens session first

**Setup:** Same hotspot and devices as Scenario 1. The iPhone opens the app and starts the session first.

**Steps:**
1. On the laptop, open the app and join by scanning the iPhone's QR code.
2. Watch the avatar state on both devices.
3. Repeat the 5 + 5 photo sends from Scenario 1 (iPhone to laptop, then laptop to iPhone).

**Pass condition:** Avatar reaches `Connected` within 15 s of joining, with no prompt on either device. Each send shows progress within 2 s of pressing send.

**Record:** Browser versions. Pass or fail. Time to `Connected`. Time to first progress for each send. For any failure, the `Details` readout and the webrtc-internals ICE state.

## Scenario 3 — Android hotspot, laptop client

**Setup:** Android hotspot on (Wi‑Fi hotspot, not USB or Bluetooth tethering). Laptop joins the hotspot Wi‑Fi. Android phone opens the app in Chrome.

**Steps:**
1. Start a session on the Android phone and join from the laptop by QR code.
2. Watch for either an automatic connection or a `Can't reach` state. Note the time the state appears.
3. If `Can't reach` appears, press **Allow camera and retry** on the help card. Grant camera permission if asked. Then wait for the connection on whichever device shows the card.
4. If the connection is still not made, press **Try again**.
5. Send one 10 MB photo in each direction once connected.

**Pass condition:** Either (a) automatic `Connected` with no prompt, or (b) `Can't reach` appears within about 25 s and a successful `Connected` follows after **Allow camera and retry** on **either** device. The 10 MB send works in both directions.

**Record:** Android and Chrome versions. Which path happened (a or b). Time to `Can't reach` (if any) and to `Connected`. Pass or fail. For any failure, the `Details` readout from both devices if available.

## Scenario 4 — Normal router (regression)

**Setup:** iPhone and laptop both on the same home or office Wi‑Fi router, with no hotspot involved.

**Steps:**
1. Open the app on the iPhone and start a session. Join from the laptop by QR code.
2. Watch the time to `Connected`.
3. Send a 50 MB file from the iPhone to the laptop.
4. Send a 50 MB file from the laptop to the iPhone.

**Pass condition:** `Connected` within 5 s. Both 50 MB transfers complete with no `Can't reach`, `Connection lost`, or `Transfer stalled` message.

**Record:** Browser versions. Pass or fail. Time to `Connected`. Transfer time for each 50 MB file. Any help card that appeared.

## Scenario 5 — Mid-send failure

**Setup:** iPhone and laptop connected (Scenario 1 or 4 setup). A 200 MB file is ready on the sending device.

**Steps:**
1. Start a 200 MB send from the sender to the receiver.
2. Once progress is visible, turn Wi‑Fi off on the **receiver**. On the iPhone, use Control Centre; on the laptop, disable Wi‑Fi from the network menu.
3. Watch the sender's screen. Time how long it takes to show an error.
4. Confirm the sender's Send button is usable again (it can be pressed to start a new send, or it is enabled after the error).

**Pass condition:** Within 15 s of turning Wi‑Fi off, the sender shows either `Connection lost` or `Transfer stalled — check the connection and try again`. The Send button is usable again afterwards. The app does not hang on "Preparing transfer…" or on progress that never moves.

**Record:** Which message appeared and when (seconds after Wi‑Fi off). Whether Send was usable afterwards. Pass or fail. The `Details` readout from the sender.

## Scenario 6 — Help card copy, Details values, and Try again

**Setup:** Reproduce a `Can't reach` state (for example, Scenario 3 on a hotspot where the peer stays unreachable). The help card must be visible before you start. If the hotspot scenario connects automatically, force a stall by putting the receiving phone's Safari in the background for 60 s before joining, or by joining from a device on a different network.

**Steps:**
1. Read the help card copy aloud. Compare it with the copy in design spec §4.3: "Can't reach *<device>* directly.", the explanation about phone hotspots and camera access, and the buttons **Allow camera and retry**, **Try again**, **Details**.
2. Click **Details** and compare each field with design spec §4.3: ICE state, number of hidden (`.local`) host candidates, guesses tried, and whether local candidates are revealed. Also note the restart count.
3. Click **Try again**. Confirm a new offer is sent. In webrtc-internals, look for a new `setLocalDescription` with a later timestamp than the first.
4. Confirm the **Details** values update after the retry: `Details` shows `Local address revealed: yes` after **Allow camera and retry**, and `chrome://webrtc-internals` on the laptop lists a local host candidate whose address is an IP, not a `.local` name.
5. Leave the card alone and watch it for 90 s. Confirm it does not disappear and reappear on its own.

**Pass condition:** Help card copy matches the spec. Every `Details` field is present and its value is consistent with webrtc-internals. **Try again** produces a new `setLocalDescription` in webrtc-internals. The card stays put for 90 s without flapping.

**Record:** Quote the help card copy as shown. Paste the `Details` readout before and after **Try again**. Note the timestamps of the two `setLocalDescription` events. Pass or fail, with the reason for any mismatch.

## Results summary

Fill in one line per scenario: `S1 PASS/FAIL — iOS 18.x Safari, Brave x.y — notes`.

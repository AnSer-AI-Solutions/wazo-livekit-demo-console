# Wazo LiveKit Demo Console

## AnSer LiveKit demo handoff

This fork adds a **LiveKit demo** control to an established Wazo WebRTC call.
It keeps the customer on the original call while temporarily adding the single
`realtime_lab/livekit_demo/v2` LiveKit persona as a third participant.

The control uses Wazo's user-scoped ad-hoc conference API:

1. Hold the existing customer session and call Wazo destination `9450`.
2. When the LiveKit SIP leg answers, resolve both browser sessions to their
   current calld channel records, then create a conference from the original
   operator host, customer peer, and LiveKit peer IDs.
3. Mute the operator at Wazo before resuming the host, then locally mute the
   browser microphone as defense in depth.
4. On **End demo**, enable the browser microphone and await Wazo's server-side
   unmute before removing only the LiveKit participant.

The controller never transfers, redials, or hangs up the customer session. It
also listens for calld's `conference_adhoc_participant_left` event, so a remote
customer or LiveKit hangup is handled after the temporary browser demo session
has been redirected. It never deletes the ad-hoc conference because Wazo
defines conference deletion as hanging up every participant. If removing
LiveKit or restoring the operator fails, the controller retains the conference
identity and offers a retry without dialing another persona.

### Required telephony configuration

- Reserve Wazo dialplan destination `9450` for the LiveKit demo. Change
  `liveKitDemoDestination` in `src/config.js` only if the reserved destination
  changes.
- Route that destination through a Wazo PJSIP trunk to the Development LiveKit
  Cloud project's SIP ingress.
- Create one long-lived LiveKit inbound trunk and one dispatch rule for this
  destination. The dispatch rule must target agent `voice-agent` with job
  metadata:

  ```json
  {"client_id":"realtime_lab","persona_id":"livekit_demo","flow_version":"v2"}
  ```

- Grant the operator token the narrow Wazo ACLs required by the SDK calls:
  `calld.users.me.calls.read`,
  `calld.users.me.conferences.adhoc.create`,
  `calld.users.me.conferences.adhoc.participants.delete`,
  `calld.users.me.calls.{call_id}.mute.start.update`, and
  `calld.users.me.calls.{call_id}.mute.stop.update`.

No LiveKit API key or LiveKit trunk credential is sent to the browser. Wazo's
normal WebRTC endpoint credential is still handled by the Wazo SDK. Store the
LiveKit SIP trunk credential in the approved runtime secret manager and apply
the Wazo and LiveKit configuration through their managed configuration
surfaces.

The page pins `@wazo/sdk` 0.49.4. In addition to the controller's explicit
calld lookup, that release includes WebSocket call-ID mapping needed by current
Wazo WebRTC integrations.

### Verification

```sh
yarn install --frozen-lockfile
yarn test:livekit-demo
yarn lint:livekit-demo
python3 -m http.server 3001
```

The deterministic visual fixture is available at
`http://localhost:3001/tests/fixtures/livekit-demo.html`. It exercises start
and end states without placing a real call. A live acceptance test still needs
one Wazo operator account with the ACLs above and a test customer destination;
success requires the customer call ID to remain unchanged before, during, and
after the demo.

After the reviewed plugin is installed on Wazo, the operator console is at
`https://<wazo-host>/wazo-livekit-demo-console/`. This is separate from the
Wazo administration UI at `/login/`.

> [!NOTE]
> This repository is community-maintained.
> Have questions or need help? Join us on [Mattermost](https://mm.wazo.community/wazo-platform/)

A simple demonstration of Wazo's WebRTC SDK

## Running

Open `index.html` with your favorite browser.

Or run on the current folder :

```sh
python -m SimpleHTTPServer
```

And open `localhost:8000` on your browser.

![Main screenshot](/screenshots/screen1.png?raw=true "Main")

## Alternative installation

It's possible to install this demo as a plugin:

```sh
apt install wazo-plugind-cli
wazo-plugind-cli -c 'install git https://github.com/AnSer-AI-Solutions/wazo-livekit-demo-console'
```

Open your browser to `https://server/wazo-livekit-demo-console/`.

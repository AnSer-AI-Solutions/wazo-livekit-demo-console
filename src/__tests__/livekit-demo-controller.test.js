const fs = require('fs');
const path = require('path');
const {
  LiveKitDemoController,
  LIVEKIT_DEMO_STATES,
} = require('../livekit-demo-controller');

const makeSession = (sipCallId, callId = null) => ({
  callId,
  conference: false,
  getId: () => sipCallId,
  is(other) {
    return Boolean(other) && other.getId() === sipCallId;
  },
  setIsConference(value) {
    this.conference = value;
  },
  sipCallId,
});

const makeCall = (id, sipCallId, peerId) => ({
  id,
  sipCallId,
  talkingToIds: [peerId],
});

const deferred = () => {
  let reject;
  let resolve;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, reject, resolve };
};

const makeHarness = () => {
  const calls = [];
  const customer = makeSession('customer-sip-call');
  const demo = makeSession('demo-sip-call');
  const customerCall = makeCall(
    'customer-host-call',
    'customer-sip-call',
    'customer-peer-call',
  );
  const demoCall = makeCall('demo-host-call', 'demo-sip-call', 'demo-peer-call');
  const phone = {
    call: jest.fn(async destination => {
      calls.push(`phone.call:${destination}`);
      return demo;
    }),
    hangup: jest.fn(async session => {
      calls.push(`phone.hangup:${session.getId()}`);
      return true;
    }),
    hold: jest.fn(async session => {
      calls.push(`phone.hold:${session.getId()}`);
    }),
    mute: jest.fn(session => {
      calls.push(`phone.mute-local:${session.getId()}`);
    }),
    resume: jest.fn(async session => {
      calls.push(`phone.resume:${session.getId()}`);
    }),
    unmute: jest.fn(session => {
      calls.push(`phone.unmute-local:${session.getId()}`);
    }),
  };
  const calld = {
    createAdHocConference: jest.fn(async (hostId, participantIds) => {
      calls.push(`calld.conference:${hostId}:${participantIds.join(',')}`);
      return { conference_id: 'conference-1' };
    }),
    listCalls: jest.fn(async () => [customerCall, demoCall]),
    mute: jest.fn(async callId => {
      calls.push(`calld.mute:${callId}`);
    }),
    removeAdHocConferenceParticipant: jest.fn(async (conferenceId, callId) => {
      calls.push(`calld.remove:${conferenceId}:${callId}`);
    }),
    unmute: jest.fn(async callId => {
      calls.push(`calld.unmute:${callId}`);
    }),
  };
  const onStateChange = jest.fn();
  const controller = new LiveKitDemoController({
    calld,
    destination: '9450',
    onStateChange,
    phone,
    resolutionAttempts: 3,
    resolutionDelayMs: 0,
    wait: async () => {},
  });

  return {
    calld,
    calls,
    controller,
    customer,
    customerCall,
    demo,
    demoCall,
    onStateChange,
    phone,
  };
};

const activate = async harness => {
  await harness.controller.start(harness.customer);
  await harness.controller.handleAccepted(harness.demo);
};

describe('LiveKitDemoController', () => {
  test('holds the existing customer call and dials exactly one demo leg', async () => {
    const { calls, controller, customer, phone } = makeHarness();

    const demo = await controller.start(customer);

    expect(demo.getId()).toBe('demo-sip-call');
    expect(calls).toEqual([
      'phone.hold:customer-sip-call',
      'phone.call:9450',
    ]);
    expect(phone.call).toHaveBeenCalledTimes(1);
    expect(controller.snapshot().state).toBe(LIVEKIT_DEMO_STATES.DIALING);
  });

  test('resolves real calld channels before creating and muting the bridge', async () => {
    const harness = makeHarness();
    await activate(harness);

    expect(harness.calls).toEqual([
      'phone.hold:customer-sip-call',
      'phone.call:9450',
      'calld.conference:customer-host-call:customer-peer-call,demo-peer-call',
      'calld.mute:customer-host-call',
      'phone.resume:customer-sip-call',
      'phone.mute-local:customer-sip-call',
    ]);
    expect(harness.customer.call).toBe(harness.customerCall);
    expect(harness.demo.call).toBe(harness.demoCall);
    expect(harness.customer.conference).toBe(true);
    expect(harness.controller.snapshot()).toMatchObject({
      conferenceId: 'conference-1',
      state: LIVEKIT_DEMO_STATES.ACTIVE,
    });
  });

  test('waits for both calld peer IDs instead of manufacturing them', async () => {
    const harness = makeHarness();
    harness.calld.listCalls
      .mockResolvedValueOnce([harness.customerCall])
      .mockResolvedValueOnce([harness.customerCall, harness.demoCall]);

    await activate(harness);

    expect(harness.calld.listCalls).toHaveBeenCalledTimes(2);
    expect(harness.calld.createAdHocConference).toHaveBeenCalledWith(
      'customer-host-call',
      ['customer-peer-call', 'demo-peer-call'],
    );
  });

  test('restores the operator before removing only the AI participant', async () => {
    const harness = makeHarness();
    await activate(harness);
    harness.calls.length = 0;

    await harness.controller.stop();

    expect(harness.calls).toEqual([
      'phone.unmute-local:customer-sip-call',
      'calld.unmute:customer-host-call',
      'calld.remove:conference-1:demo-peer-call',
    ]);
    expect(harness.phone.hangup).not.toHaveBeenCalledWith(harness.customer);
    expect(harness.controller.snapshot().state).toBe(LIVEKIT_DEMO_STATES.IDLE);
  });

  test('restores the same customer call when dialing the AI fails', async () => {
    const harness = makeHarness();
    harness.phone.call.mockImplementationOnce(async () => {
      harness.calls.push('phone.call:9450');
      throw new Error('route unavailable');
    });

    await expect(harness.controller.start(harness.customer))
      .rejects.toThrow('route unavailable');

    expect(harness.calls).toEqual([
      'phone.hold:customer-sip-call',
      'phone.call:9450',
      'phone.unmute-local:customer-sip-call',
      'phone.resume:customer-sip-call',
    ]);
    expect(harness.phone.hangup).not.toHaveBeenCalledWith(harness.customer);
    expect(harness.controller.snapshot()).toMatchObject({
      error: 'route unavailable',
      state: LIVEKIT_DEMO_STATES.IDLE,
    });
  });

  test('restores the held customer when the demo ends before answer', async () => {
    const harness = makeHarness();
    await harness.controller.start(harness.customer);
    harness.calls.length = 0;

    expect(harness.controller.shouldSkipAutoResumeForEnded(harness.demo)).toBe(true);
    await harness.controller.handleEnded(harness.demo);

    expect(harness.calls).toEqual([
      'phone.unmute-local:customer-sip-call',
      'phone.resume:customer-sip-call',
    ]);
    expect(harness.controller.snapshot().state).toBe(LIVEKIT_DEMO_STATES.IDLE);
  });

  test('rejects a second start while a demo is already in progress', async () => {
    const harness = makeHarness();
    await harness.controller.start(harness.customer);

    await expect(harness.controller.start(harness.customer))
      .rejects.toThrow('already in progress');
    expect(harness.phone.call).toHaveBeenCalledTimes(1);
  });

  test('keeps conference identity after removal failure and retries without redialing', async () => {
    const harness = makeHarness();
    harness.calld.removeAdHocConferenceParticipant
      .mockRejectedValueOnce(new Error('temporary calld error'))
      .mockResolvedValueOnce();
    await activate(harness);

    await expect(harness.controller.stop()).rejects.toThrow('temporary calld error');

    expect(harness.controller.snapshot()).toMatchObject({
      conferenceId: 'conference-1',
      state: LIVEKIT_DEMO_STATES.REMOVE_FAILED,
    });
    await harness.controller.stop();
    expect(harness.calld.removeAdHocConferenceParticipant).toHaveBeenCalledTimes(2);
    expect(harness.phone.call).toHaveBeenCalledTimes(1);
    expect(harness.controller.snapshot().state).toBe(LIVEKIT_DEMO_STATES.IDLE);
  });

  test('retries a failed server unmute without getting stuck in stopping', async () => {
    const harness = makeHarness();
    harness.calld.unmute
      .mockRejectedValueOnce(new Error('mute service unavailable'))
      .mockResolvedValueOnce();
    await activate(harness);

    await expect(harness.controller.stop()).rejects.toThrow('mute service unavailable');
    expect(harness.controller.snapshot().state).toBe(LIVEKIT_DEMO_STATES.REMOVE_FAILED);
    expect(harness.calld.removeAdHocConferenceParticipant).not.toHaveBeenCalled();

    await harness.controller.stop();
    expect(harness.calld.unmute).toHaveBeenCalledTimes(2);
    expect(harness.calld.removeAdHocConferenceParticipant).toHaveBeenCalledTimes(1);
    expect(harness.controller.snapshot().state).toBe(LIVEKIT_DEMO_STATES.IDLE);
  });

  test('fails closed when conference creation has an ambiguous response', async () => {
    const harness = makeHarness();
    harness.calld.createAdHocConference.mockRejectedValueOnce(new Error('bridge failed'));

    await harness.controller.start(harness.customer);
    await expect(harness.controller.handleAccepted(harness.demo))
      .rejects.toThrow('bridge failed');

    expect(harness.controller.snapshot().state).toBe(LIVEKIT_DEMO_STATES.REMOVE_FAILED);
    expect(harness.phone.hangup).not.toHaveBeenCalled();
    await harness.controller.handleConferenceParticipantLeft({
      data: {
        call_id: 'customer-peer-call',
        conference_id: 'conference-1',
      },
    });
    expect(harness.phone.call).toHaveBeenCalledTimes(1);
    expect(harness.calld.removeAdHocConferenceParticipant).toHaveBeenCalledWith(
      'conference-1',
      'demo-peer-call',
    );
    expect(harness.controller.snapshot().state).toBe(LIVEKIT_DEMO_STATES.IDLE);
  });

  test('hangs up the exact demo session after a definitive create rejection', async () => {
    const harness = makeHarness();
    const rejected = new Error('invalid participant');
    rejected.status = 400;
    rejected.errorId = 'participant-call-not-found';
    harness.calld.createAdHocConference.mockRejectedValueOnce(rejected);

    await harness.controller.start(harness.customer);
    await expect(harness.controller.handleAccepted(harness.demo))
      .rejects.toThrow('invalid participant');

    expect(harness.phone.hangup).toHaveBeenCalledWith(harness.demo);
    expect(harness.controller.snapshot()).toMatchObject({
      error: 'invalid participant',
      state: LIVEKIT_DEMO_STATES.IDLE,
    });
  });

  test('unmutes after an ambiguous server-mute failure', async () => {
    const harness = makeHarness();
    harness.calld.mute.mockImplementationOnce(async callId => {
      harness.calls.push(`calld.mute:${callId}`);
      throw new Error('mute response lost');
    });

    await harness.controller.start(harness.customer);
    await expect(harness.controller.handleAccepted(harness.demo))
      .rejects.toThrow('mute response lost');

    expect(harness.calld.unmute).toHaveBeenCalledWith('customer-host-call');
    expect(harness.calld.removeAdHocConferenceParticipant).toHaveBeenCalledWith(
      'conference-1',
      'demo-peer-call',
    );
    expect(harness.controller.snapshot()).toMatchObject({
      error: 'mute response lost',
      state: LIVEKIT_DEMO_STATES.IDLE,
    });
  });

  test('ignores the expected browser-side demo leg ending during bridge creation', async () => {
    const harness = makeHarness();
    await harness.controller.start(harness.customer);
    const accepted = harness.controller.handleAccepted(harness.demo);

    expect(harness.controller.shouldSkipAutoResumeForEnded(harness.demo)).toBe(true);
    await harness.controller.handleEnded(harness.demo);
    await accepted;

    expect(harness.controller.snapshot().state).toBe(LIVEKIT_DEMO_STATES.ACTIVE);
  });

  test('treats all participants as ended when the browser conference host ends', async () => {
    const harness = makeHarness();
    await activate(harness);

    expect(harness.controller.shouldSkipAutoResumeForEnded(harness.customer)).toBe(true);
    await harness.controller.handleEnded(harness.customer);

    expect(harness.calld.removeAdHocConferenceParticipant).not.toHaveBeenCalled();
    expect(harness.phone.hangup).not.toHaveBeenCalledWith(harness.customer);
    expect(harness.controller.snapshot().state).toBe(LIVEKIT_DEMO_STATES.IDLE);
  });

  test('restores the operator when the remote LiveKit channel leaves', async () => {
    const harness = makeHarness();
    await activate(harness);

    await harness.controller.handleConferenceParticipantLeft({
      data: {
        call_id: 'demo-peer-call',
        conference_id: 'conference-1',
      },
    });

    expect(harness.calld.unmute).toHaveBeenCalledWith('customer-host-call');
    expect(harness.calld.removeAdHocConferenceParticipant).not.toHaveBeenCalled();
    expect(harness.controller.snapshot().state).toBe(LIVEKIT_DEMO_STATES.IDLE);
  });

  test('removes LiveKit when the remote customer channel leaves', async () => {
    const harness = makeHarness();
    await activate(harness);

    await harness.controller.handleConferenceParticipantLeft({
      data: {
        call_id: 'customer-peer-call',
        conference_id: 'conference-1',
      },
    });

    expect(harness.calld.removeAdHocConferenceParticipant).toHaveBeenCalledWith(
      'conference-1',
      'demo-peer-call',
    );
    expect(harness.controller.snapshot().state).toBe(LIVEKIT_DEMO_STATES.IDLE);
  });

  test('treats an already-absent LiveKit participant as successful cleanup', async () => {
    const harness = makeHarness();
    const notFound = new Error('participant not found');
    notFound.response = { status: 404 };
    harness.calld.removeAdHocConferenceParticipant.mockRejectedValueOnce(notFound);
    await activate(harness);

    await harness.controller.stop();

    expect(harness.controller.snapshot().state).toBe(LIVEKIT_DEMO_STATES.IDLE);
  });

  test('treats calld participant-call-not-found as successful cleanup', async () => {
    const harness = makeHarness();
    const notFound = new Error('participant is not in conference');
    notFound.status = 400;
    notFound.errorId = 'participant-call-not-found';
    harness.calld.removeAdHocConferenceParticipant.mockRejectedValueOnce(notFound);
    await activate(harness);

    await harness.controller.stop();

    expect(harness.controller.snapshot().state).toBe(LIVEKIT_DEMO_STATES.IDLE);
  });

  test('serializes a customer ending while stop is waiting for server unmute', async () => {
    const harness = makeHarness();
    const unmute = deferred();
    harness.calld.unmute.mockImplementationOnce(async callId => {
      harness.calls.push(`calld.unmute:${callId}`);
      return unmute.promise;
    });
    await activate(harness);

    const stopping = harness.controller.stop();
    await Promise.resolve();
    const ending = harness.controller.handleEnded(harness.customer);
    unmute.resolve();
    await Promise.all([stopping, ending]);

    expect(harness.calld.removeAdHocConferenceParticipant).not.toHaveBeenCalled();
    expect(harness.controller.snapshot().state).toBe(LIVEKIT_DEMO_STATES.IDLE);
    await harness.controller.start(harness.customer);
    expect(harness.phone.call).toHaveBeenCalledTimes(2);
  });

  test('cleans up if the customer ends while server unmute rejects', async () => {
    const harness = makeHarness();
    const unmute = deferred();
    harness.calld.unmute.mockImplementationOnce(async callId => {
      harness.calls.push(`calld.unmute:${callId}`);
      return unmute.promise;
    });
    await activate(harness);

    const stopping = harness.controller.stop();
    await Promise.resolve();
    const ending = harness.controller.handleEnded(harness.customer);
    unmute.reject(new Error('customer channel vanished'));
    await Promise.all([stopping, ending]);

    expect(harness.calld.removeAdHocConferenceParticipant).not.toHaveBeenCalled();
    expect(harness.controller.snapshot().state).toBe(LIVEKIT_DEMO_STATES.IDLE);
  });

  test('buffers participant-left while the conference response is pending', async () => {
    const harness = makeHarness();
    const conference = deferred();
    harness.calld.createAdHocConference.mockReturnValueOnce(conference.promise);
    await harness.controller.start(harness.customer);
    const accepting = harness.controller.handleAccepted(harness.demo);
    await new Promise(resolve => setImmediate(resolve));

    const leaving = harness.controller.handleConferenceParticipantLeft({
      data: {
        call_id: 'demo-peer-call',
        conference_id: 'conference-1',
      },
    });
    conference.resolve({ conference_id: 'conference-1' });
    await Promise.all([accepting, leaving]);

    expect(harness.calld.mute).not.toHaveBeenCalled();
    expect(harness.controller.snapshot().state).toBe(LIVEKIT_DEMO_STATES.IDLE);
  });

  test('never hangs up a browser demo session that ended during joining', async () => {
    const harness = makeHarness();
    const conference = deferred();
    harness.calld.createAdHocConference.mockReturnValueOnce(conference.promise);
    await harness.controller.start(harness.customer);
    const accepting = harness.controller.handleAccepted(harness.demo);
    await Promise.resolve();
    await Promise.resolve();
    await harness.controller.handleEnded(harness.demo);
    conference.reject(new Error('bridge failed after redirect'));

    await expect(accepting).rejects.toThrow('bridge failed after redirect');

    expect(harness.phone.hangup).not.toHaveBeenCalled();
    expect(harness.controller.snapshot().state).toBe(LIVEKIT_DEMO_STATES.REMOVE_FAILED);
  });

  test('pins a Wazo SDK release with WebSocket call-ID support', () => {
    const html = fs.readFileSync(path.join(__dirname, '../../index.html'), 'utf8');
    expect(html).toContain('@wazo/sdk@0.49.4/dist/wazo-sdk.js');
    expect(html).not.toContain('@wazo/sdk@0.37.16');
  });
});

/* eslint-disable no-underscore-dangle, class-methods-use-this, no-await-in-loop */

const LIVEKIT_DEMO_STATES = Object.freeze({
  ACTIVE: 'active',
  DIALING: 'dialing',
  IDLE: 'idle',
  JOINING: 'joining',
  PREPARING: 'preparing',
  REMOVE_FAILED: 'remove_failed',
  STOPPING: 'stopping',
});

const errorMessage = error => (error instanceof Error ? error.message : String(error));

const sessionId = session => {
  if (!session) {
    return null;
  }

  if (typeof session.getId === 'function') {
    return session.getId();
  }

  return session.id || null;
};

const sameSession = (left, right) => {
  if (!left || !right) {
    return false;
  }
  if (left === right) {
    return true;
  }

  const leftId = sessionId(left);
  const rightId = sessionId(right);
  return Boolean(leftId && rightId && leftId === rightId);
};

const eventData = event => (event && event.data ? event.data : event || {});

const isAlreadyRemoved = error => Boolean(error && (
  error.status === 404
  || error.statusCode === 404
  || (error.response && error.response.status === 404)
  || error.errorId === 'participant-call-not-found'
  || error.error_id === 'participant-call-not-found'
  || (error.response && error.response.data
    && error.response.data.error_id === 'participant-call-not-found')
));

const errorStatus = error => (error && (
  error.status
  || error.statusCode
  || (error.response && error.response.status)
));

const isDefinitiveClientRejection = error => {
  const status = Number(errorStatus(error));
  return status >= 400 && status < 500;
};

class LiveKitDemoController {
  constructor({
    calld,
    destination,
    onStateChange = () => {},
    phone,
    resolutionAttempts = 10,
    resolutionDelayMs = 150,
    wait = delay => new Promise(resolve => setTimeout(resolve, delay)),
  }) {
    if (!calld || !phone) {
      throw new Error('Wazo phone and call-control clients are required');
    }

    this.calld = calld;
    this.destination = String(destination || '').trim();
    this.onStateChange = onStateChange;
    this.phone = phone;
    this.resolutionAttempts = resolutionAttempts;
    this.resolutionDelayMs = resolutionDelayMs;
    this.wait = wait;
    this.context = null;
    this.customerSession = null;
    this.demoSession = null;
    this.error = null;
    this.state = LIVEKIT_DEMO_STATES.IDLE;
  }

  snapshot() {
    return {
      conferenceId: this.context ? this.context.conferenceId : null,
      customerSessionId: sessionId(this.customerSession),
      demoSessionId: sessionId(this.demoSession),
      error: this.error,
      state: this.state,
    };
  }

  isCustomerSession(session) {
    return sameSession(session, this.customerSession);
  }

  isDemoSession(session) {
    return sameSession(session, this.demoSession);
  }

  shouldSkipAutoResumeForEnded(session) {
    if (this.isCustomerSession(session)) {
      return true;
    }

    return this.isDemoSession(session) && this.state !== LIVEKIT_DEMO_STATES.IDLE;
  }

  async start(customerSession) {
    if (this.state !== LIVEKIT_DEMO_STATES.IDLE) {
      throw new Error('A LiveKit demo is already in progress');
    }
    if (!this.destination) {
      throw new Error('The LiveKit demo destination is not configured');
    }
    if (!customerSession) {
      throw new Error('An established Wazo customer call is required');
    }

    const context = {
      cleanupPromise: null,
      conferenceCreateAttempted: false,
      conferenceId: null,
      customerCall: null,
      customerGone: false,
      customerHeld: false,
      customerPeerGone: false,
      customerResumed: false,
      customerSession,
      demoCall: null,
      demoBrowserGone: false,
      demoGone: false,
      demoSession: null,
      pendingConferenceId: null,
      queue: Promise.resolve(),
      serverMuted: false,
    };
    this.context = context;
    this.customerSession = customerSession;
    this.demoSession = null;
    this._setState(LIVEKIT_DEMO_STATES.PREPARING);

    try {
      await this.phone.hold(customerSession);
      context.customerHeld = true;
      this._setState(LIVEKIT_DEMO_STATES.DIALING);
      context.demoSession = await this.phone.call(this.destination, false);
      this.demoSession = context.demoSession;
      if (!context.demoSession) {
        throw new Error('Wazo did not create the LiveKit demo call');
      }
      this._notify();
      return context.demoSession;
    } catch (error) {
      await this._cleanupNow(context, error);
      throw error;
    }
  }

  async handleAccepted(session) {
    const { context } = this;
    if (
      !context
      || this.state !== LIVEKIT_DEMO_STATES.DIALING
      || !this.isDemoSession(session)
    ) {
      return false;
    }

    context.demoSession = session;
    this.demoSession = session;
    this._setState(LIVEKIT_DEMO_STATES.JOINING);

    return this._enqueue(context, async () => {
      try {
        const { customerCall, demoCall } = await this._resolveCalls(context);
        context.customerCall = customerCall;
        context.demoCall = demoCall;
        context.customerSession.callId = customerCall.id;
        context.customerSession.call = customerCall;
        context.demoSession.callId = demoCall.id;
        context.demoSession.call = demoCall;

        context.conferenceCreateAttempted = true;
        const conference = await this.calld.createAdHocConference(
          customerCall.id,
          [customerCall.talkingToIds[0], demoCall.talkingToIds[0]],
        );
        if (
          context.pendingConferenceId
          && context.pendingConferenceId !== conference.conference_id
        ) {
          throw new Error('Wazo returned conflicting conference identities');
        }
        context.conferenceId = conference.conference_id;
        context.customerSession.setIsConference(true);

        if (context.customerGone || context.customerPeerGone || context.demoGone) {
          return false;
        }

        context.serverMuted = true;
        await this.calld.mute(customerCall.id);
        if (context.customerGone || context.customerPeerGone || context.demoGone) {
          return false;
        }

        await this.phone.resume(context.customerSession);
        context.customerResumed = true;
        this.phone.mute(context.customerSession, false);
        if (context.customerGone || context.customerPeerGone || context.demoGone) {
          return false;
        }

        this._setState(LIVEKIT_DEMO_STATES.ACTIVE);
        return true;
      } catch (error) {
        if (!context.conferenceId && isDefinitiveClientRejection(error)) {
          context.conferenceCreateAttempted = false;
        }
        if (!context.cleanupPromise) {
          await this._cleanupNow(context, error);
        }
        throw error;
      }
    });
  }

  async stop() {
    const { context } = this;
    if (!context || this.state === LIVEKIT_DEMO_STATES.IDLE) {
      return false;
    }
    if (this.state === LIVEKIT_DEMO_STATES.JOINING) {
      throw new Error('The LiveKit demo is still joining the call');
    }

    return this._requestCleanup(context);
  }

  async handleEnded(session) {
    const { context } = this;
    if (!context) {
      return false;
    }

    if (this.isCustomerSession(session)) {
      context.customerGone = true;
      // The browser session owns the ad-hoc host channel. Calld tears down all
      // remaining conference participants when that host departs.
      context.demoGone = true;
      return this._requestCleanup(context);
    }

    if (!this.isDemoSession(session)) {
      return false;
    }

    // Calld redirects the remote AI channel and intentionally destroys this
    // temporary browser-side session while the ad-hoc conference is created.
    if (this.state === LIVEKIT_DEMO_STATES.JOINING || context.conferenceId) {
      context.demoBrowserGone = true;
      return false;
    }

    context.demoGone = true;
    return this._requestCleanup(context);
  }

  async handleConferenceParticipantLeft(event) {
    const { context } = this;
    const data = eventData(event);
    if (!context || !context.customerCall || !context.demoCall) {
      return false;
    }

    const customerPeerId = context.customerCall && context.customerCall.talkingToIds[0];
    const demoPeerId = context.demoCall && context.demoCall.talkingToIds[0];
    if (context.conferenceId && data.conference_id !== context.conferenceId) {
      return false;
    }
    if (data.call_id === demoPeerId) {
      context.demoGone = true;
    } else if (data.call_id === customerPeerId) {
      context.customerPeerGone = true;
    } else if (data.call_id === context.customerCall.id) {
      context.customerGone = true;
      context.demoGone = true;
    } else {
      return false;
    }

    if (!context.conferenceId) {
      if (!context.conferenceCreateAttempted || !data.conference_id) {
        return false;
      }
      context.pendingConferenceId = data.conference_id;
      if (this.state === LIVEKIT_DEMO_STATES.REMOVE_FAILED) {
        context.conferenceId = data.conference_id;
      }
    }

    return this._requestCleanup(context);
  }

  _enqueue(context, operation) {
    const result = context.queue.then(operation, operation);
    context.queue = result.catch(() => {});
    return result;
  }

  _requestCleanup(context) {
    if (context.cleanupPromise) {
      return context.cleanupPromise;
    }

    this._setState(LIVEKIT_DEMO_STATES.STOPPING);
    const cleanup = this._enqueue(context, () => this._cleanupNow(context));
    context.cleanupPromise = cleanup.finally(() => {
      if (this.context === context) {
        context.cleanupPromise = null;
      }
    });
    return context.cleanupPromise;
  }

  async _resolveCalls(context) {
    for (let attempt = 0; attempt < this.resolutionAttempts; attempt += 1) {
      const calls = await this.calld.listCalls();
      const customerCall = this._findSessionCall(calls, context.customerSession);
      const demoCall = this._findSessionCall(calls, context.demoSession);
      if (
        customerCall
        && demoCall
        && customerCall.talkingToIds.length === 1
        && demoCall.talkingToIds.length === 1
      ) {
        return { customerCall, demoCall };
      }

      if (attempt < this.resolutionAttempts - 1) {
        await this.wait(this.resolutionDelayMs);
      }
    }

    throw new Error('Wazo call channels were not ready for the LiveKit bridge');
  }

  _findSessionCall(calls, session) {
    const sipCallId = session.sipCallId || sessionId(session);
    return calls.find(call => (
      (sipCallId && call.sipCallId === sipCallId)
      || (session.callId && call.id === session.callId)
    ));
  }

  async _cleanupNow(context, originalError = null) {
    const failures = [];
    let operatorRestored = context.customerGone || context.customerPeerGone;

    if (!context.customerGone) {
      try {
        this.phone.unmute(context.customerSession, false);
        if (context.serverMuted && context.customerCall) {
          await this.calld.unmute(context.customerCall.id);
          context.serverMuted = false;
        }
        if (
          !context.customerGone
          && !context.customerPeerGone
          && context.customerHeld
          && !context.customerResumed
        ) {
          await this.phone.resume(context.customerSession);
          context.customerResumed = true;
        }
        operatorRestored = true;
      } catch (error) {
        if (context.customerGone || context.customerPeerGone) {
          operatorRestored = true;
        } else {
          failures.push(`operator restore failed: ${errorMessage(error)}`);
        }
      }
    }

    // Never remove the demo before the operator has been restored. Otherwise
    // an unmute outage could leave the customer alone with a muted operator.
    if (operatorRestored && !context.demoGone && context.demoSession) {
      try {
        if (context.conferenceId && context.demoCall) {
          await this.calld.removeAdHocConferenceParticipant(
            context.conferenceId,
            context.demoCall.talkingToIds[0],
          );
        } else if (context.demoBrowserGone || context.conferenceCreateAttempted) {
          throw new Error('demo conference cleanup is awaiting exact Wazo conference evidence');
        } else {
          const hungUp = await this.phone.hangup(context.demoSession);
          if (hungUp !== true) {
            throw new Error('Wazo did not confirm the demo browser session hangup');
          }
        }
        context.demoGone = true;
      } catch (error) {
        if (isAlreadyRemoved(error)) {
          context.demoGone = true;
        } else {
          failures.push(`demo cleanup failed: ${errorMessage(error)}`);
        }
      }
    }

    if (failures.length) {
      const prefix = originalError ? `${errorMessage(originalError)}; ` : '';
      const failure = `${prefix}${failures.join('; ')}`;
      this._setState(LIVEKIT_DEMO_STATES.REMOVE_FAILED, failure);
      if (!originalError) {
        throw new Error(failure);
      }
      return false;
    }

    this._clear(context, originalError ? errorMessage(originalError) : null);
    return true;
  }

  _clear(context, error = null) {
    if (this.context !== context) {
      return;
    }

    this.context = null;
    this.customerSession = null;
    this.demoSession = null;
    this._setState(LIVEKIT_DEMO_STATES.IDLE, error);
  }

  _notify() {
    this.onStateChange(this.snapshot());
  }

  _setState(state, error = null) {
    this.state = state;
    this.error = error;
    this._notify();
  }
}

const exported = {
  LIVEKIT_DEMO_STATES,
  LiveKitDemoController,
};

if (typeof window !== 'undefined') {
  window.AnserLiveKitDemo = exported;
}

if (typeof module !== 'undefined') {
  module.exports = exported;
}

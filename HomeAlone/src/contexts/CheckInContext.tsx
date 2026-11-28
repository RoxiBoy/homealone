import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { AppState, AppStateStatus, Linking, ScrollView } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { View, Text, Button, YStack, XStack } from 'tamagui';
import { useAuth } from './AuthContext';
import { apiFetch, ApiError } from '../config/api';
import { onCheckInPush } from '../services/checkInEvents';
import { acknowledgeCheckInPrompt } from '../services/checkInPrompt';
import { runAlarmInCallCheck } from '../services/activityResetWorker';
import {
  markCheckInAlertShown,
  setCheckInUiVisible,
} from '../services/checkInActivityGuard';
import { clearFullScreenCheckInAlert } from '../services/fullScreenCheckIn';
import { colors } from '../theme/colors';

const PENDING_CHECKIN_KEY = '@homealone/pendingCheckin';
const PENDING_CHECKIN_TTL_MS = 300_000; // 5 minutes
const PENDING_SESSION_POLL_MS = 10_000;

export type CheckInSession = {
  _id: string;
  status: 'pending' | 'ok' | 'emergency' | 'expired';
  createdAt?: string;
  responseDeadline: string; // ISO string
  promptedAt?: string | null;
  escalationDeadline?: string | null;
};

type CheckInResolution = {
  sessionId?: string | null;
  status?: string;
  resolutionReason?: string | null;
  resolvedAt?: string | null;
};

type ActiveCheckInState = 'none' | 'pending' | 'emergency' | 'resolved';

type ActiveCheckInResponse = {
  state?: ActiveCheckInState;
  session: CheckInSession | null;
  resolution?: CheckInResolution | null;
  serverTime?: string;
  nextCheckInAt?: string | null;
};

type Friend = {
  _id: string;
  name: string;
  phone: string;
  countryCode?: string;
  email?: string;
  priority: number;
};

type CheckInContextValue = {
  activeSession: CheckInSession | null;
  refreshActiveSession: () => Promise<void>;
};

const CheckInContext = createContext<CheckInContextValue | undefined>(undefined);

const POLL_APP_STATE = true; // simple hook to re-check when app comes to foreground

function deriveCheckInState(data: ActiveCheckInResponse): ActiveCheckInState {
  if (data.state) return data.state;
  if (data.session?.status === 'pending') return 'pending';
  if (data.session?.status === 'emergency') return 'emergency';
  if (data.session) return 'resolved';
  return 'none';
}

function isAbortOrNetworkError(error: unknown): boolean {
  const err = error as ApiError;
  return !err?.status;
}

export const CheckInProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { token, user, updateUser } = useAuth();
  const [activeSession, setActiveSession] = useState<CheckInSession | null>(null);
  const [countdownSeconds, setCountdownSeconds] = useState<number | null>(null);
  const [showEmergencyNotice, setShowEmergencyNotice] = useState(false);
  const [emergencyNoticeUnconfirmed, setEmergencyNoticeUnconfirmed] = useState(false);
  const [showFriendsModal, setShowFriendsModal] = useState(false);
  const [friends, setFriends] = useState<Friend[]>([]);
  const [activityNotice, setActivityNotice] = useState<string | null>(null);
  const [respondError, setRespondError] = useState<string | null>(null);
  const [promptAckRetryVersion, setPromptAckRetryVersion] = useState(0);
  const intervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const activeSessionRef = useRef<CheckInSession | null>(null);
  const tokenRef = useRef<string | null>(null);
  const countdownSecondsRef = useRef<number | null>(null);
  const countdownSessionIdRef = useRef<string | null>(null);
  const alarmCheckSessionIdsRef = useRef<Set<string>>(new Set());
  const promptAckSessionIdsRef = useRef<Set<string>>(new Set());
  const promptAckRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastResolvedNoticeSessionIdRef = useRef<string | null>(null);

  const notificationsSilenced = user?.effectiveDnd ?? user?.dnd ?? false;

  // Keep refs in sync with state
  useEffect(() => {
    activeSessionRef.current = activeSession;
  }, [activeSession]);

  useEffect(() => {
    tokenRef.current = token;
  }, [token]);

  useEffect(() => {
    countdownSecondsRef.current = countdownSeconds;
  }, [countdownSeconds]);

  const clearTimer = useCallback(() => {
    if (intervalRef.current) {
      clearInterval(intervalRef.current);
      intervalRef.current = null;
      countdownSessionIdRef.current = null;
      console.log('[CheckInContext] Cleared countdown timer');
    }
  }, []);

  const handleResolved = useCallback(
    (resolution?: CheckInResolution | null) => {
      const hadPendingSession = activeSessionRef.current?.status === 'pending';

      activeSessionRef.current = null;
      setActiveSession(null);
      setCountdownSeconds(null);
      setShowEmergencyNotice(false);
      setEmergencyNoticeUnconfirmed(false);
      setRespondError(null);
      clearFullScreenCheckInAlert();
      clearTimer();

      // Only announce an activity resolution when a pending prompt was actually
      // on screen. An old `ok` session from days ago is still returned by the
      // API and must not pop a notice on app launch.
      if (hadPendingSession && resolution?.resolutionReason === 'activity') {
        const sessionId = resolution.sessionId || null;
        // The latest resolved session stays in the API response. Show the
        // notice once, never on every foreground refresh.
        if (!sessionId || lastResolvedNoticeSessionIdRef.current !== sessionId) {
          if (sessionId) {
            lastResolvedNoticeSessionIdRef.current = sessionId;
          }
          setActivityNotice('You were active, so this check-in was cancelled.');
        }
      }
    },
    [clearTimer],
  );

  const handleTimerExpired = useCallback(
    async (sessionOverride?: CheckInSession | null) => {
      console.log('[CheckInContext] ===== TIMER EXPIRED =====');
      console.log('[CheckInContext] User did not respond to check-in prompt');

      const currentSession = sessionOverride || activeSessionRef.current;
      const currentToken = tokenRef.current;

      console.log('[CheckInContext] Current session from ref:', currentSession?._id);
      console.log('[CheckInContext] Current token from ref:', currentToken ? 'present' : 'missing');

      if (!currentSession) {
        // There is no pending session to escalate. Never claim an emergency.
        clearFullScreenCheckInAlert();
        setShowEmergencyNotice(false);
        setEmergencyNoticeUnconfirmed(false);
        setCountdownSeconds(null);
        clearTimer();
        return;
      }

      if (!currentToken) {
        console.log('[CheckInContext] No token available');
        clearFullScreenCheckInAlert();
        setShowEmergencyNotice(true);
        setEmergencyNoticeUnconfirmed(true);
        setCountdownSeconds(null);
        clearTimer();
        return;
      }

      try {
        console.log('[CheckInContext] Calling getActiveSession to confirm server state');
        const response = await apiFetch<ActiveCheckInResponse>('/checkins/active', {
          method: 'GET',
          token: currentToken,
        });

        if (
          Object.prototype.hasOwnProperty.call(response, 'nextCheckInAt') &&
          user?.nextCheckInAt !== (response.nextCheckInAt || null)
        ) {
          updateUser({ nextCheckInAt: response.nextCheckInAt || null });
        }

        console.log('[CheckInContext] Server response:', JSON.stringify(response, null, 2));
        const state = deriveCheckInState(response);

        if (state === 'emergency') {
          console.log('[CheckInContext] ✅ Session escalated to emergency on server');
          activeSessionRef.current = response.session;
          setActiveSession(response.session);
          markCheckInAlertShown();
          clearFullScreenCheckInAlert();
          setShowEmergencyNotice(true);
          setEmergencyNoticeUnconfirmed(false);
          setCountdownSeconds(null);
          clearTimer();
          return;
        }

        if (state === 'pending') {
          const pending = response.session;
          if (pending) {
            activeSessionRef.current = pending;
            setActiveSession(pending);
          }
          // The local response timer can expire before the server's grace
          // cutoff. Keep the prompt visible until the authoritative deadline.
          const serverNow = response.serverTime ? new Date(response.serverTime).getTime() : Date.now();
          const deadline = pending?.promptedAt
            ? pending.responseDeadline
            : pending?.escalationDeadline || pending?.responseDeadline;
          const remaining = deadline
            ? Math.max(0, Math.ceil((new Date(deadline).getTime() - serverNow) / 1000))
            : 1;
          setShowEmergencyNotice(false);
          setEmergencyNoticeUnconfirmed(false);
          clearTimer();
          countdownSessionIdRef.current = pending?._id || currentSession._id;
          setCountdownSeconds(Math.max(1, remaining));
          intervalRef.current = setInterval(() => {
            setCountdownSeconds(prev => (prev === null || prev <= 0 ? prev : prev - 1));
          }, 1000);
          return;
        }

        // The session was resolved (by activity, another device, or the user).
        // This is the false-alarm path: clear the alarm without showing an
        // emergency notice.
        handleResolved(response.resolution);
      } catch (err) {
        console.error('[CheckInContext] Error during timer expiration:', err);
        // We could not confirm with the server. Do not clear silently, but do
        // not falsely claim that contacts were notified.
        clearFullScreenCheckInAlert();
        setShowEmergencyNotice(true);
        setEmergencyNoticeUnconfirmed(true);
        setCountdownSeconds(null);
        clearTimer();
      }
    },
    [clearTimer, handleResolved, updateUser, user?.nextCheckInAt],
  );

  const maybeRunAlarmInCallCheck = useCallback((session: CheckInSession) => {
    if (session.status !== 'pending') return;
    if (alarmCheckSessionIdsRef.current.has(session._id)) return;

    alarmCheckSessionIdsRef.current.add(session._id);
    console.log('[CheckInContext] Running alarm-time in-call check for session', session._id);

    runAlarmInCallCheck({
      tokenOverride: tokenRef.current || undefined,
      sessionStartedAt: session.createdAt,
    }).catch(error => {
      console.log('[CheckInContext] Alarm-time activity check failed', error);
    });
  }, []);

  const fetchActiveSession = useCallback(async () => {
    if (!token) return;

    console.log('[CheckInContext] Fetching active session from server');

    try {
      const data = await apiFetch<ActiveCheckInResponse>('/checkins/active', {
        method: 'GET',
        token,
      });

      if (
        Object.prototype.hasOwnProperty.call(data, 'nextCheckInAt') &&
        user?.nextCheckInAt !== (data.nextCheckInAt || null)
      ) {
        updateUser({ nextCheckInAt: data.nextCheckInAt || null });
      }

      const state = deriveCheckInState(data);

      if (state === 'none' || state === 'resolved' || !data.session) {
        console.log('[CheckInContext] No active check-in session', state);
        handleResolved(data.resolution);
        return;
      }

      const session = data.session;
      const previousSessionId = activeSessionRef.current?._id;
      console.log('[CheckInContext] Active session received', session);

      setActiveSession(session);
      activeSessionRef.current = session;
      if (previousSessionId !== session._id) {
        setRespondError(null);
      }

      if (state === 'emergency' || session.status === 'emergency') {
        console.log('[CheckInContext] Session already in emergency state');
        markCheckInAlertShown();
        setCountdownSeconds(null);
        setShowEmergencyNotice(true);
        setEmergencyNoticeUnconfirmed(false);
        clearTimer();
        return;
      }

      if (state === 'pending' || session.status === 'pending') {
        markCheckInAlertShown();
        maybeRunAlarmInCallCheck(session);

        if (!session.promptedAt) {
          // The server starts the countdown when the client acknowledges that
          // it posted the prompt, not when the scheduler created the session.
          clearTimer();
          setCountdownSeconds(null);
          return;
        }

        const deadline = new Date(session.responseDeadline).getTime();
        const now = data.serverTime ? new Date(data.serverTime).getTime() : Date.now();
        const remainingMs = deadline - now;
        const remaining = Math.max(0, Math.ceil(remainingMs / 1000));

        if (remainingMs > 0) {
          // Guard: if a countdown is already running for this exact session,
          // don't tear it down and restart — this prevents the modal from
          // flickering/disappearing when fetchActiveSession is re-triggered
          // by notification events or AppState changes.
          if (
            intervalRef.current &&
            countdownSessionIdRef.current === session._id &&
            countdownSecondsRef.current !== null &&
            countdownSecondsRef.current > 0
          ) {
            console.log(
              '[CheckInContext] Countdown already running for session',
              session._id,
              '— skipping restart',
            );
            return;
          }

          console.log('[CheckInContext] Starting countdown', remaining, 'seconds');
          clearTimer();
          countdownSessionIdRef.current = session._id;
          setCountdownSeconds(remaining);
          intervalRef.current = setInterval(() => {
            setCountdownSeconds(prev => {
              if (prev === null || prev <= 0) return prev;
              return prev - 1;
            });
          }, 1000);
        } else {
          console.log('[CheckInContext] Session pending but deadline passed, escalating immediately');
          clearTimer();
          handleTimerExpired(session);
        }
        return;
      }

      // Unknown/legacy status: treat as resolved, not as an emergency.
      handleResolved(null);
    } catch (e) {
      console.log('[CheckInContext] Error fetching active session', e);
    }
  }, [token, handleResolved, handleTimerExpired, maybeRunAlarmInCallCheck, clearTimer, updateUser, user?.nextCheckInAt]);

  // A pending prompt can be surfaced by an FCM notification or by the app's
  // active-session fetch. Acknowledge once per session; the endpoint is also
  // safe to call from the background push handler.
  useEffect(() => {
    if (
      !token ||
      activeSession?.status !== 'pending' ||
      activeSession.promptedAt ||
      notificationsSilenced ||
      showFriendsModal ||
      AppState.currentState !== 'active'
    ) return;
    const sessionId = activeSession._id;
    if (promptAckSessionIdsRef.current.has(sessionId)) return;
    promptAckSessionIdsRef.current.add(sessionId);

    acknowledgeCheckInPrompt(sessionId, token)
      .then(response => {
        if (response.state !== 'pending' || !response.session) {
          fetchActiveSession();
          return;
        }
        if (activeSessionRef.current?._id !== sessionId) return;

        const acknowledged = response.session;
        activeSessionRef.current = acknowledged;
        setActiveSession(acknowledged);
        setShowEmergencyNotice(false);
        setEmergencyNoticeUnconfirmed(false);
        if (promptAckRetryTimerRef.current) {
          clearTimeout(promptAckRetryTimerRef.current);
          promptAckRetryTimerRef.current = null;
        }
        const serverNow = response.serverTime ? new Date(response.serverTime).getTime() : Date.now();
        const remaining = Math.max(
          0,
          Math.ceil((new Date(acknowledged.responseDeadline).getTime() - serverNow) / 1000),
        );
        clearTimer();
        countdownSessionIdRef.current = sessionId;
        setCountdownSeconds(remaining);
        if (remaining > 0) {
          intervalRef.current = setInterval(() => {
            setCountdownSeconds(prev => (prev === null || prev <= 0 ? prev : prev - 1));
          }, 1000);
        }
      })
      .catch((error: ApiError) => {
        console.log('[CheckInContext] Prompt delivery acknowledgement failed', error?.message || error);
        // Old servers ignore this additive endpoint. If ack did not reach the
        // server, the grace cutoff remains the authoritative deadline.
        const current = activeSessionRef.current;
        if (current?._id !== sessionId) return;
        const deadline = current.promptedAt
          ? current.responseDeadline
          : current.escalationDeadline || current.responseDeadline;
        const remaining = Math.max(
          0,
          Math.ceil((new Date(deadline).getTime() - Date.now()) / 1000),
        );
        clearTimer();
        setCountdownSeconds(remaining);
        if (remaining > 0) {
          countdownSessionIdRef.current = sessionId;
          intervalRef.current = setInterval(() => {
            setCountdownSeconds(prev => (prev === null || prev <= 0 ? prev : prev - 1));
          }, 1000);
        }
        if (error?.status !== 404) {
          const cutoff = current.escalationDeadline ? new Date(current.escalationDeadline).getTime() : Infinity;
          if (Date.now() < cutoff) {
            promptAckSessionIdsRef.current.delete(sessionId);
            if (promptAckRetryTimerRef.current) clearTimeout(promptAckRetryTimerRef.current);
            promptAckRetryTimerRef.current = setTimeout(() => {
              promptAckRetryTimerRef.current = null;
              setPromptAckRetryVersion(version => version + 1);
            }, 5000);
          }
        }
      });
  }, [token, activeSession?._id, activeSession?.status, activeSession?.promptedAt, promptAckRetryVersion, fetchActiveSession, clearTimer, notificationsSilenced, showFriendsModal]);

  // When the local countdown reaches 0, escalate immediately.
  useEffect(() => {
    if (countdownSeconds !== 0) return;
    clearTimer();
    handleTimerExpired();
  }, [countdownSeconds, handleTimerExpired, clearTimer]);

  // While a pending check-in is open, poll the server so an activity-resolved
  // session dismisses the alarm promptly even if no push arrives.
  useEffect(() => {
    if (!token || activeSession?.status !== 'pending') return;

    const id = setInterval(() => {
      fetchActiveSession();
    }, PENDING_SESSION_POLL_MS);

    return () => clearInterval(id);
  }, [token, activeSession?._id, activeSession?.status, fetchActiveSession]);

  // Keep the foreground activity watcher quiet while the alarm UI is visible.
  useEffect(() => {
    const visible = !!activeSession || showEmergencyNotice || showFriendsModal;
    setCheckInUiVisible(visible);
    return () => setCheckInUiVisible(false);
  }, [activeSession, showEmergencyNotice, showFriendsModal]);

  useEffect(() => {
    if (!activityNotice) return;
    const timer = setTimeout(() => setActivityNotice(null), 6000);
    return () => clearTimeout(timer);
  }, [activityNotice]);

  const checkPendingCheckin = useCallback(async (): Promise<boolean> => {
    try {
      const raw = await AsyncStorage.getItem(PENDING_CHECKIN_KEY);
      if (!raw) return false;

      await AsyncStorage.removeItem(PENDING_CHECKIN_KEY);
      const { timestamp } = JSON.parse(raw);
      if (Date.now() - timestamp < PENDING_CHECKIN_TTL_MS) {
        fetchActiveSession();
        return true;
      }
    } catch (e) {
      console.log('[CheckInContext] Error checking pending checkin', e);
    }
    return false;
  }, [fetchActiveSession]);

  useEffect(() => {
    if (!token) {
      if (promptAckRetryTimerRef.current) {
        clearTimeout(promptAckRetryTimerRef.current);
        promptAckRetryTimerRef.current = null;
      }
      promptAckSessionIdsRef.current.clear();
      clearFullScreenCheckInAlert();
      setActiveSession(null);
      setCountdownSeconds(null);
      setShowEmergencyNotice(false);
      setEmergencyNoticeUnconfirmed(false);
      setShowFriendsModal(false);
      setActivityNotice(null);
      setRespondError(null);
      clearTimer();
      return;
    }

    fetchActiveSession();

    // On mount, check if a background FCM handler stored a pending checkin flag.
    // This handles the cold-start case where the app was launched by a
    // full-screen notification intent and the session may already exist.
    checkPendingCheckin();
  }, [token, fetchActiveSession, checkPendingCheckin, clearTimer]);

  useEffect(() => {
    if (!POLL_APP_STATE || !token) return;

    const onChange = async (state: AppStateStatus) => {
      if (state !== 'active') return;

      // Check if a background handler stored a pending checkin flag.
      // This handles the background→foreground transition where the
      // fullScreenAction may not reliably trigger an AppState change.
      const handled = await checkPendingCheckin();
      if (handled) return;

      fetchActiveSession();
    };

    const sub = AppState.addEventListener('change', onChange);
    return () => sub.remove();
  }, [token, fetchActiveSession, checkPendingCheckin]);

  // When a check-in FCM push is received while the app is in the foreground,
  // push.ts will emit an event. Listen for it and refresh the active session
  // so the in-app "Are you okay?" modal appears.
  useEffect(() => {
    if (!token) return;

    const unsubscribe = onCheckInPush(() => {
      fetchActiveSession();
    });

    return unsubscribe;
  }, [token, fetchActiveSession]);

  // Debug: Log when friends modal state changes
  useEffect(() => {
    console.log('[CheckInContext] showFriendsModal changed:', showFriendsModal);
    console.log('[CheckInContext] friends array:', JSON.stringify(friends, null, 2));
    console.log('[CheckInContext] friends.length:', friends.length);
  }, [showFriendsModal, friends]);

  const handleRespondOk = async () => {
    if (!token || !activeSession) return;

    setRespondError(null);

    try {
      console.log('[CheckInContext] Sending OK response for session', activeSession._id);
      const response = await apiFetch<{ user?: { nextCheckInAt?: string | null } }>(`/checkins/${activeSession._id}/ok`, {
        method: 'POST',
        token,
      });
      if (response.user && Object.prototype.hasOwnProperty.call(response.user, 'nextCheckInAt')) {
        updateUser({ nextCheckInAt: response.user.nextCheckInAt || null });
      }
      console.log('[CheckInContext] OK response acknowledged by server');
      handleResolved(null);
    } catch (e) {
      const error = e as ApiError;
      console.log('[CheckInContext] Error sending OK response', error, 'status', error?.status);

      if (error?.status === 409) {
        // Another process (activity, another device, or the scheduler) already
        // moved the session. Let the server tell us the current state.
        await fetchActiveSession();
        return;
      }

      if (isAbortOrNetworkError(e)) {
        setRespondError('Could not reach HomeAlone. Check your connection and try again.');
      } else {
        setRespondError('Could not confirm your status. Please try again.');
      }
      // Keep the prompt and alarm visible so the user can retry.
    }
  };

  const handleNotOkay = async () => {
    if (!token || !activeSession) {
      console.log('[CheckInContext] No token or active session');
      return;
    }

    clearFullScreenCheckInAlert();
    setCountdownSeconds(null);
    clearTimer();

    // Trigger server-side emergency protocol immediately (SMS, call, email)
    try {
      console.log('[CheckInContext] User pressed "I\'m Not OK" - triggering emergency protocol');
      await apiFetch(`/checkins/${activeSession._id}/emergency`, {
        method: 'POST',
        token,
      });
      console.log('[CheckInContext] Emergency protocol triggered on server');
    } catch (err) {
      console.error('[CheckInContext] Error triggering emergency protocol:', err);
    }

    // Fetch friends list so user can also call directly
    try {
      const friendsList = await apiFetch<Friend[]>('/friends', {
        method: 'GET',
        token,
      });
      setFriends(friendsList || []);
    } catch (err) {
      console.error('[CheckInContext] Error fetching friends:', err);
      setFriends([]);
    }

    setShowFriendsModal(true);
  };

  const handleCallFriend = (friend: Friend) => {
    const phoneNumber = `${friend.countryCode || ''}${friend.phone}`;
    const url = `tel:${phoneNumber}`;
    console.log('[CheckInContext] Opening phone dialer for', friend.name, 'at', phoneNumber);
    Linking.openURL(url).catch(err => {
      console.error('[CheckInContext] Error opening phone dialer:', err);
    });
  };

  const handleImSafe = async () => {
    if (!token || !activeSession) {
      clearFullScreenCheckInAlert();
      setShowFriendsModal(false);
      handleResolved(null);
      return;
    }

    try {
      console.log('[CheckInContext] User pressed "I\'m Safe" - marking session as OK');
      await apiFetch(`/checkins/${activeSession._id}/ok`, {
        method: 'POST',
        token,
      });
      console.log('[CheckInContext] Session marked as OK, timer reset');
    } catch (e) {
      const error = e as ApiError;
      console.log('[CheckInContext] Error marking session as OK:', error, 'status', error?.status);

      if (error?.status === 409) {
        // The session was already escalated. Clear the user-level emergency
        // state so the user can acknowledge they are safe.
        try {
          await apiFetch('/users/check-in-status', {
            method: 'POST',
            token,
            body: JSON.stringify({ status: 'ok' }),
          });
        } catch (statusError) {
          console.log('[CheckInContext] Error clearing emergency status', statusError);
        }
      } else {
        setRespondError('Could not reach HomeAlone. Check your connection and try again.');
        return;
      }
    }

    clearFullScreenCheckInAlert();
    setShowFriendsModal(false);
    handleResolved(null);
  };

  const handleClearEmergency = async () => {
    if (!token) {
      clearFullScreenCheckInAlert();
      setShowEmergencyNotice(false);
      handleResolved(null);
      return;
    }

    try {
      console.log('[CheckInContext] Clearing emergency status');
      await apiFetch('/users/check-in-status', {
        method: 'POST',
        token,
        body: JSON.stringify({ status: 'ok' }),
      });
    } catch (e) {
      console.log('[CheckInContext] Error clearing emergency status', e);
    } finally {
      clearFullScreenCheckInAlert();
      setShowEmergencyNotice(false);
      handleResolved(null);
    }
  };

  const value: CheckInContextValue = {
    activeSession,
    refreshActiveSession: fetchActiveSession,
  };

  const showCheckInPrompt =
    (!!activeSession &&
      activeSession.status === 'pending' &&
      !showFriendsModal &&
      !notificationsSilenced);

  return (
    <CheckInContext.Provider value={value}>
      {children}

      {/* Brief, non-blocking activity notice. Only shown when activity
          resolved a pending check-in, never for routine postponement. */}
      {activityNotice && (
        <View
          position="absolute"
          top={40}
          left={16}
          right={16}
          pointerEvents="none"
          zIndex={1000}
        >
          <YStack
            padding={12}
            backgroundColor={colors.bg.card}
            borderRadius={12}
            borderWidth={1}
            borderColor={colors.border}
          >
            <Text fontSize={15} lineHeight={21} textAlign="center" color={colors.text.primary}>
              {activityNotice}
            </Text>
          </YStack>
        </View>
      )}

      {/* Full-screen check-in alert */}
      {showCheckInPrompt && (
        <View
          position="absolute"
          top={0}
          left={0}
          right={0}
          bottom={0}
          backgroundColor={colors.overlay}
          justifyContent="center"
          alignItems="center"
        >
          <YStack
            width="90%"
            padding={24}
            space={16}
            backgroundColor={colors.bg.card}
            borderRadius={8}
          >
            <Text
              fontSize={32}
              lineHeight={38}
              fontWeight="900"
              textAlign="center"
              color={colors.text.primary}
            >
              Are you okay?
            </Text>
            <Text fontSize={18} lineHeight={25} color={colors.text.secondary} textAlign="center">
              Please confirm your safety.
            </Text>
            <>
              <Text fontSize={44} fontWeight="900" textAlign="center" color={colors.secondary.dark}>
                {countdownSeconds === null ? 'Checking…' : `${countdownSeconds}s`}
              </Text>
              <Text fontSize={15} color={colors.text.tertiary} textAlign="center" marginTop={-8}>
                time remaining
              </Text>
            </>

            <YStack space={10} marginTop={8}>
              <Button
                height={64}
                borderRadius={14}
                backgroundColor={colors.accent.success}
                borderWidth={0}
                onPress={handleRespondOk}
              >
                <Text fontSize={22} fontWeight="900" color="#FFFFFF">
                  I'm OK
                </Text>
              </Button>
              <Button
                height={58}
                borderRadius={14}
                backgroundColor="transparent"
                borderWidth={1}
                borderColor={colors.border}
                onPress={() => handleNotOkay()}
              >
                <Text fontSize={19} fontWeight="800" color={colors.text.primary}>
                  I'm Not OK
                </Text>
              </Button>
            </YStack>

            {respondError && (
              <Text fontSize={14} lineHeight={20} textAlign="center" color={colors.accent.danger}>
                {respondError}
              </Text>
            )}
          </YStack>
        </View>
      )}

      {/* Friends modal - shown when user presses "I'm Not OK" */}
      {showFriendsModal && (
        <View
          position="absolute"
          top={0}
          left={0}
          right={0}
          bottom={0}
          backgroundColor={colors.overlay}
          justifyContent="center"
          alignItems="center"
        >
          <YStack
            width="90%"
            maxHeight="80%"
            padding={24}
            backgroundColor={colors.bg.card}
            borderRadius={8}
          >
            <Text fontSize={26} fontWeight="900" textAlign="center" color={colors.text.primary} marginBottom={8}>
              Emergency Contacts
            </Text>
            <Text fontSize={18} color={colors.text.secondary} textAlign="center" marginBottom={16}>
              Call someone who can help you
            </Text>

            <View style={{ maxHeight: 300 }}>
              <ScrollView>
                <YStack space={8}>
                  {friends.length === 0 ? (
                    <View backgroundColor={colors.bg.subtle} padding={16} borderRadius={12}>
                      <Text fontSize={15} textAlign="center" color={colors.text.secondary}>
                        No emergency contacts found. Please add contacts in settings.
                      </Text>
                    </View>
                  ) : (
                    friends
                      .slice()
                      .sort((a, b) => a.priority - b.priority)
                      .map((friend, index) => (
                        <View
                          key={friend._id || `friend-${index}`}
                          backgroundColor={colors.bg.subtle}
                          padding={12}
                          borderRadius={12}
                        >
                          <XStack alignItems="center" justifyContent="space-between">
                            <YStack flex={1} marginRight={12}>
                              <Text fontSize={19} fontWeight="800" color={colors.text.primary}>
                                {friend.name}
                              </Text>
                              <Text fontSize={15} color={colors.text.secondary}>
                                {friend.countryCode || ''}{friend.phone}
                              </Text>
                            </YStack>
                            <Button
                              height={44}
                              borderRadius={12}
                              backgroundColor={colors.accent.success}
                              borderWidth={0}
                              paddingHorizontal={20}
                              onPress={() => handleCallFriend(friend)}
                            >
                              <Text fontSize={17} fontWeight="900" color="#FFFFFF">
                                Call
                              </Text>
                            </Button>
                          </XStack>
                        </View>
                      ))
                  )}
                </YStack>
              </ScrollView>
            </View>

            {respondError && (
              <Text fontSize={14} lineHeight={20} textAlign="center" color={colors.accent.danger} marginTop={8}>
                {respondError}
              </Text>
            )}

            <Button
              height={52}
              borderRadius={14}
              backgroundColor={colors.primary.base}
              borderWidth={0}
              marginTop={16}
              onPress={handleImSafe}
            >
              <Text fontSize={19} fontWeight="900" color="#FFFFFF">
                I'm Safe Now
              </Text>
            </Button>
          </YStack>
        </View>
      )}

      {/* Emergency-protocol-initiated notice */}
      {showEmergencyNotice && (
        <View
          position="absolute"
          top={0}
          left={0}
          right={0}
          bottom={0}
          backgroundColor={colors.overlay}
          justifyContent="center"
          alignItems="center"
        >
          <YStack
            width="85%"
            padding={24}
            space={16}
            backgroundColor={colors.bg.card}
            borderRadius={8}
          >
            <Text fontSize={26} fontWeight="900" textAlign="center" color={colors.accent.danger}>
              {emergencyNoticeUnconfirmed ? 'Status Unconfirmed' : 'Emergency Alert Sent'}
            </Text>
            <Text fontSize={18} lineHeight={25} color={colors.text.secondary} textAlign="center">
              {emergencyNoticeUnconfirmed
                ? 'HomeAlone could not confirm your status with the server. Your emergency contact may still be notified automatically. Check your connection or call your contact.'
                : 'Your emergency contact has been notified via SMS and email (if provided). They should reach out to you soon.'}
            </Text>

            <Button
              height={52}
              borderRadius={14}
              backgroundColor={colors.primary.base}
              borderWidth={0}
              marginTop={8}
              onPress={handleClearEmergency}
            >
              <Text fontSize={19} fontWeight="900" color="#FFFFFF">
                I'm safe now
              </Text>
            </Button>
          </YStack>
        </View>
      )}
    </CheckInContext.Provider>
  );
};

export const useCheckIn = (): CheckInContextValue => {
  const ctx = useContext(CheckInContext);
  if (!ctx) {
    throw new Error('useCheckIn must be used within a CheckInProvider');
  }
  return ctx;
};

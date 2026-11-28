import React, { useEffect, useMemo, useState } from 'react';
import { Alert, AppState, Platform, ScrollView, Share } from 'react-native';
import { Text, Button, YStack, XStack } from 'tamagui';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { useAuth } from '../../contexts/AuthContext';
import { useDashboard } from '../../contexts/DashboardContext';
import { apiFetch } from '../../config/api';
import { AppCard } from '../../components/AppCard';
import { AppToggle } from '../../components/AppToggle';
import { AppSectionHeader } from '../../components/AppSectionHeader';
import { AppCollapsibleSection } from '../../components/AppCollapsibleSection';
import {
  hasCallStatePermission,
  requestCallStatePermissionFromSettings,
} from '../../services/callStatePermission';
import {
  canScheduleExactAlarms,
  canUseFullScreenIntent,
  openExactAlarmSettings,
  openFullScreenIntentSettings,
} from '../../services/usageStats';
import { colors } from '../../theme/colors';

const ACTIVITY_SETTINGS_KEY = '@homealone/activity-settings';

const CHECK_IN_OPTIONS = [1, 2, 4, 6, 8, 12, 24];
const COUNTDOWN_OPTIONS = [1, 2, 5, 10, 15, 30, 60];

type DndReason = 'manual' | 'sleep' | null;

type ActivitySettings = {
  checkInTime: number;
  countdownTime: number;
  dnd: boolean;
  sleepTimerEnabled: boolean;
  sleepStartHour: number;
  sleepEndHour: number;
  sleepTimezone: string;
  effectiveDnd: boolean;
  dndReason: DndReason;
  dndUntil: string | null;
};

type ReferralInfo = {
  code: string | null;
  shareLink: string | null;
  referredBy: string | null;
  stats: {
    signups: number;
    conversions: number;
    rewardCents: number;
    rewardDollars: number;
  };
  rewardGrantedAt: string | null;
};

const getDeviceTimezone = () => {
  try {
    const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return timezone || 'UTC';
  } catch {
    return 'UTC';
  }
};

const DEFAULT_SETTINGS: ActivitySettings = {
  checkInTime: 2,
  countdownTime: 2,
  dnd: false,
  sleepTimerEnabled: false,
  sleepStartHour: 21,
  sleepEndHour: 7,
  sleepTimezone: getDeviceTimezone(),
  effectiveDnd: false,
  dndReason: null,
  dndUntil: null,
};

const formatHourLabel = (hour: number) => {
  const normalized = ((hour % 24) + 24) % 24;
  const suffix = normalized >= 12 ? 'PM' : 'AM';
  const hour12 = normalized % 12 === 0 ? 12 : normalized % 12;
  return `${hour12} ${suffix}`;
};

const buildSettingsFromPayload = (
  payload: Partial<{
    checkInIntervalHours: number;
    emergencyCountdownMinutes: number;
    dnd: boolean;
    sleepTimerEnabled: boolean;
    sleepStartHour: number;
    sleepEndHour: number;
    sleepTimezone: string;
    effectiveDnd: boolean;
    dndReason: DndReason;
    dndUntil?: string | null;
  }>,
  fallback: ActivitySettings,
): ActivitySettings => ({
  checkInTime:
    typeof payload.checkInIntervalHours === 'number'
      ? payload.checkInIntervalHours
      : fallback.checkInTime,
  countdownTime:
    typeof payload.emergencyCountdownMinutes === 'number'
      ? payload.emergencyCountdownMinutes
      : fallback.countdownTime,
  dnd: typeof payload.dnd === 'boolean' ? payload.dnd : fallback.dnd,
  sleepTimerEnabled:
    typeof payload.sleepTimerEnabled === 'boolean'
      ? payload.sleepTimerEnabled
      : fallback.sleepTimerEnabled,
  sleepStartHour:
    Number.isInteger(payload.sleepStartHour) ? payload.sleepStartHour! : fallback.sleepStartHour,
  sleepEndHour:
    Number.isInteger(payload.sleepEndHour) ? payload.sleepEndHour! : fallback.sleepEndHour,
  sleepTimezone:
    typeof payload.sleepTimezone === 'string' && payload.sleepTimezone
      ? payload.sleepTimezone
      : fallback.sleepTimezone,
  effectiveDnd:
    typeof payload.effectiveDnd === 'boolean' ? payload.effectiveDnd : fallback.effectiveDnd,
  dndReason:
    payload.dndReason === 'manual' || payload.dndReason === 'sleep'
      ? payload.dndReason
      : fallback.dndReason,
  dndUntil:
    payload.dndUntil === null
      ? null
      : typeof payload.dndUntil === 'string'
        ? payload.dndUntil
        : fallback.dndUntil,
});

const formatters = {
  interval: (h: number) => `${h} ${h === 1 ? 'hour' : 'hours'}`,
  countdown: (m: number) => `${m} ${m === 1 ? 'min' : 'mins'}`,
  hour: (h: number) => formatHourLabel(h),
};

const formatMoney = (cents: number) => `$${(Number(cents || 0) / 100).toFixed(0)}`;

type SettingsTabProps = {
  initialOpenSection?: string;
  onboardingPrompt?: string;
  onboardingContinueLabel?: string;
  onOnboardingSettingSaved?: (
    section: 'checkin-interval' | 'countdown' | 'sleep',
    value: string,
  ) => void;
  onOnboardingReferralReviewed?: () => void;
};

const SettingsTab: React.FC<SettingsTabProps> = ({
  initialOpenSection,
  onboardingPrompt,
  onboardingContinueLabel,
  onOnboardingSettingSaved,
  onOnboardingReferralReviewed,
}) => {
  const { token, notificationsEnabled, user, updateUser } = useAuth();
  const { updateDashboardSettings } = useDashboard();
  const [settings, setSettings] = useState<ActivitySettings>({
    ...DEFAULT_SETTINGS,
    dnd: user?.dnd ?? DEFAULT_SETTINGS.dnd,
    sleepTimerEnabled: user?.sleepTimerEnabled ?? DEFAULT_SETTINGS.sleepTimerEnabled,
    sleepStartHour: user?.sleepStartHour ?? DEFAULT_SETTINGS.sleepStartHour,
    sleepEndHour: user?.sleepEndHour ?? DEFAULT_SETTINGS.sleepEndHour,
    sleepTimezone: user?.sleepTimezone ?? DEFAULT_SETTINGS.sleepTimezone,
    effectiveDnd: user?.effectiveDnd ?? user?.dnd ?? DEFAULT_SETTINGS.effectiveDnd,
    dndReason: user?.dndReason ?? DEFAULT_SETTINGS.dndReason,
    dndUntil: user?.dndUntil ?? DEFAULT_SETTINGS.dndUntil,
  });
  const [loading, setLoading] = useState(true);
  const [referralLoading, setReferralLoading] = useState(false);
  const [referralInfo, setReferralInfo] = useState<ReferralInfo | null>(null);
  const [callDetectionEnabled, setCallDetectionEnabled] = useState<boolean | null>(null);
  const [callDetectionBusy, setCallDetectionBusy] = useState(false);
  const [exactAlarmAllowed, setExactAlarmAllowed] = useState<boolean | null>(null);
  const [fullScreenIntentAllowed, setFullScreenIntentAllowed] = useState<boolean | null>(null);

  useEffect(() => {
    if (Platform.OS !== 'android') return;
    let cancelled = false;
    const refresh = async () => {
      const [exact, fullScreen] = await Promise.all([
        canScheduleExactAlarms(),
        canUseFullScreenIntent(),
      ]);
      if (!cancelled) {
        setExactAlarmAllowed(exact);
        setFullScreenIntentAllowed(fullScreen);
      }
    };
    refresh();
    const sub = AppState.addEventListener('change', state => {
      if (state === 'active') refresh();
    });
    return () => {
      cancelled = true;
      sub.remove();
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    if (Platform.OS !== 'android') {
      setCallDetectionEnabled(false);
      return () => {
        cancelled = true;
      };
    }

    hasCallStatePermission()
      .then(enabled => {
        if (!cancelled) setCallDetectionEnabled(enabled);
      })
      .catch(() => {
        if (!cancelled) setCallDetectionEnabled(false);
      });

    return () => {
      cancelled = true;
    };
  }, []);

  const handleEnableCallDetection = async () => {
    setCallDetectionBusy(true);
    try {
      const result = await requestCallStatePermissionFromSettings();
      setCallDetectionEnabled(result === 'granted');
      if (result !== 'granted') {
        Alert.alert(
          'Call detection not enabled',
          'You can enable call detection later in Android Settings > Apps > HomeAlone > Permissions > Phone.',
        );
      }
    } catch (error) {
      console.log('[SettingsTab] Failed to request call-state permission', error);
    } finally {
      setCallDetectionBusy(false);
    }
  };

  useEffect(() => {
    const loadSettings = async () => {
      try {
        if (token) {
          try {
            const profile = await apiFetch<{
              checkInIntervalHours?: number;
              emergencyCountdownMinutes?: number;
              dnd?: boolean;
              sleepTimerEnabled?: boolean;
              sleepStartHour?: number;
              sleepEndHour?: number;
              sleepTimezone?: string;
              effectiveDnd?: boolean;
              dndReason?: DndReason;
              dndUntil?: string | null;
            }>('/users/profile', {
              method: 'GET',
              token,
            });

            setSettings(prev => buildSettingsFromPayload(profile, prev));
          } catch (serverError) {
            console.warn('[SettingsTab] Failed to load settings from server', serverError);
          }
        }

        const stored = await AsyncStorage.getItem(ACTIVITY_SETTINGS_KEY);
        if (stored) {
          const parsed = JSON.parse(stored) as Partial<ActivitySettings>;
          setSettings(current => ({
            ...current,
            checkInTime: parsed.checkInTime ?? current.checkInTime,
            countdownTime: parsed.countdownTime ?? current.countdownTime,
            dnd: parsed.dnd ?? current.dnd,
            sleepTimerEnabled: parsed.sleepTimerEnabled ?? current.sleepTimerEnabled,
            sleepStartHour: parsed.sleepStartHour ?? current.sleepStartHour,
            sleepEndHour: parsed.sleepEndHour ?? current.sleepEndHour,
            sleepTimezone: parsed.sleepTimezone ?? current.sleepTimezone,
          }));
        }
      } catch (error) {
        console.warn('[SettingsTab] Failed to load settings', error);
      } finally {
        setLoading(false);
      }
    };

    loadSettings();
  }, [token]);

  useEffect(() => {
    const loadReferralStatus = async () => {
      if (!token) return;

      try {
        setReferralLoading(true);
        const response = await apiFetch<{ referral: ReferralInfo }>('/users/referral', {
          method: 'GET',
          token,
        });
        setReferralInfo(response.referral);
        await updateUser({ referral: response.referral });
      } catch (error) {
        console.warn('[SettingsTab] Failed to load referral status', error);
      } finally {
        setReferralLoading(false);
      }
    };

    loadReferralStatus();
  }, [token, updateUser]);

  const dndStatusText = useMemo(() => {
    if (!settings.effectiveDnd) {
      return 'Check-in alerts are currently active.';
    }

    if (settings.dndReason === 'sleep') {
      return 'Check-in alerts are currently silenced by your sleep timer.';
    }

    if (settings.dndUntil) {
      return `Manual DND will turn off automatically at ${new Date(settings.dndUntil).toLocaleTimeString([], {
        hour: 'numeric',
        minute: '2-digit',
      })}.`;
    }

    return 'Manual DND will turn off automatically each morning.';
  }, [settings.dndReason, settings.dndUntil, settings.effectiveDnd]);

  const persistSettings = async (next: ActivitySettings): Promise<boolean> => {
    setSettings(next);
    updateDashboardSettings({
      checkInIntervalHours: next.checkInTime,
      emergencyCountdownMinutes: next.countdownTime,
      dnd: next.dnd,
      sleepTimerEnabled: next.sleepTimerEnabled,
      sleepStartHour: next.sleepStartHour,
      sleepEndHour: next.sleepEndHour,
      sleepTimezone: next.sleepTimezone || getDeviceTimezone(),
      effectiveDnd: next.effectiveDnd,
      dndReason: next.dndReason,
      dndUntil: next.dndUntil,
    });

    const localSettings = {
      checkInTime: next.checkInTime,
      countdownTime: next.countdownTime,
      dnd: next.dnd,
      sleepTimerEnabled: next.sleepTimerEnabled,
      sleepStartHour: next.sleepStartHour,
      sleepEndHour: next.sleepEndHour,
      sleepTimezone: next.sleepTimezone || getDeviceTimezone(),
    };

    try {
      await AsyncStorage.setItem(ACTIVITY_SETTINGS_KEY, JSON.stringify(localSettings));
    } catch (error) {
      console.warn('[SettingsTab] Failed to save settings locally', error);
    }

    if (!token) {
      updateUser({
        dnd: next.dnd,
        sleepTimerEnabled: next.sleepTimerEnabled,
        sleepStartHour: next.sleepStartHour,
        sleepEndHour: next.sleepEndHour,
        sleepTimezone: next.sleepTimezone,
        effectiveDnd: next.effectiveDnd,
        dndReason: next.dndReason,
        dndUntil: next.dndUntil,
      });
      return true;
    }

    try {
      const updatedUser = await apiFetch<any>('/users/settings', {
        method: 'PUT',
        token,
        body: JSON.stringify({
          checkInIntervalHours: next.checkInTime,
          emergencyCountdownMinutes: next.countdownTime,
          dnd: next.dnd,
          sleepTimerEnabled: next.sleepTimerEnabled,
          sleepStartHour: next.sleepStartHour,
          sleepEndHour: next.sleepEndHour,
          sleepTimezone: next.sleepTimezone || getDeviceTimezone(),
        }),
      });

      const merged = buildSettingsFromPayload(updatedUser, next);
      setSettings(merged);
      updateDashboardSettings({
        checkInIntervalHours: merged.checkInTime,
        emergencyCountdownMinutes: merged.countdownTime,
        dnd: merged.dnd,
        sleepTimerEnabled: merged.sleepTimerEnabled,
        sleepStartHour: merged.sleepStartHour,
        sleepEndHour: merged.sleepEndHour,
        sleepTimezone: merged.sleepTimezone,
        effectiveDnd: merged.effectiveDnd,
        dndReason: merged.dndReason,
        dndUntil: merged.dndUntil,
      });
      await updateUser({
        checkInIntervalHours: merged.checkInTime,
        emergencyCountdownMinutes: merged.countdownTime,
        dnd: merged.dnd,
        sleepTimerEnabled: merged.sleepTimerEnabled,
        sleepStartHour: merged.sleepStartHour,
        sleepEndHour: merged.sleepEndHour,
        sleepTimezone: merged.sleepTimezone,
        effectiveDnd: merged.effectiveDnd,
        dndReason: merged.dndReason,
        dndUntil: merged.dndUntil,
        nextCheckInAt: updatedUser?.nextCheckInAt || null,
      });
      return true;
    } catch (error) {
      console.warn('[SettingsTab] Failed to save settings on server', error);
      return false;
    }
  };

  const updateSettingsPartial = async (patch: Partial<ActivitySettings>) => {
    const next = {
      ...settings,
      ...patch,
      sleepTimezone: patch.sleepTimezone || settings.sleepTimezone || getDeviceTimezone(),
    };
    const persisted = await persistSettings(next);
    if (!persisted) return;

    if ('checkInTime' in patch) {
      onOnboardingSettingSaved?.('checkin-interval', `Check-in every ${next.checkInTime} hours`);
    } else if ('countdownTime' in patch) {
      onOnboardingSettingSaved?.('countdown', `Response time set to ${next.countdownTime} minutes`);
    } else if (
      next.sleepTimerEnabled &&
      ('sleepTimerEnabled' in patch || 'sleepStartHour' in patch || 'sleepEndHour' in patch)
    ) {
      onOnboardingSettingSaved?.(
        'sleep',
        `Sleep time set to ${formatters.hour(next.sleepStartHour)}–${formatters.hour(next.sleepEndHour)}`,
      );
    }
  };

  const shareReferralCode = async () => {
    if (!referralInfo?.code) {
      return;
    }

    const shareMessage = referralInfo.shareLink
      ? `Join me on HomeAlone and use my referral code ${referralInfo.code}. ${referralInfo.shareLink}`
      : `Join me on HomeAlone and use my referral code ${referralInfo.code}.`;

    try {
      await Share.share({
        message: shareMessage,
      });
    } catch (error) {
      console.warn('[SettingsTab] Failed to share referral code', error);
    }
  };

  return (
    <ScrollView style={{ flex: 1 }} contentContainerStyle={{ paddingBottom: 32 }}>
      <YStack padding={16} space={16}>
        {onboardingPrompt ? (
          <AppCard accent="warning">
            <Text fontSize={15} lineHeight={22} color={colors.text.primary}>
              {onboardingPrompt}
            </Text>
            {onOnboardingReferralReviewed ? (
              <Button
                marginTop={12}
                height={46}
                borderRadius={12}
                backgroundColor={colors.primary.base}
                borderWidth={0}
                onPress={onOnboardingReferralReviewed}
              >
                <Text fontSize={15} fontWeight="800" color="#FFFFFF">I Understand</Text>
              </Button>
            ) : null}
            {onboardingContinueLabel && onOnboardingSettingSaved ? (
              <Button
                marginTop={12}
                height={46}
                borderRadius={12}
                backgroundColor={colors.primary.base}
                borderWidth={0}
                disabled={loading}
                opacity={loading ? 0.6 : 1}
                onPress={() => {
                  if (initialOpenSection === 'checkin-interval') {
                    onOnboardingSettingSaved('checkin-interval', `Check-in every ${settings.checkInTime} hours`);
                  } else if (initialOpenSection === 'countdown') {
                    onOnboardingSettingSaved('countdown', `Response time set to ${settings.countdownTime} minutes`);
                  } else if (initialOpenSection === 'sleep' && settings.sleepTimerEnabled) {
                    onOnboardingSettingSaved(
                      'sleep',
                      `Sleep time set to ${formatters.hour(settings.sleepStartHour)}–${formatters.hour(settings.sleepEndHour)}`,
                    );
                  }
                }}
              >
                <Text fontSize={15} fontWeight="800" color="#FFFFFF">{onboardingContinueLabel}</Text>
              </Button>
            ) : null}
          </AppCard>
        ) : null}

        {notificationsEnabled === false && (
          <AppCard accent="danger">
            <Text fontSize={15} fontWeight="600" color={colors.accent.danger}>
              Notifications are disabled or not available.
            </Text>
            <Text fontSize={13} color={colors.text.secondary} marginTop={4}>
              Check-ins will not be reliable unless you enable notifications for HomeAlone in your
              device settings.
            </Text>
          </AppCard>
        )}

        {Platform.OS === 'android' ? (
          <AppCollapsibleSection title="Alarm delivery" subtitle="Check Android access used for timely prompts." defaultOpen={false}>
            <AppCard>
              <YStack gap={12}>
                <YStack>
                  <Text style={{ fontSize: 15, fontWeight: '700', color: colors.text.primary }}>Full-screen alarm</Text>
                  <Text style={{ fontSize: 13, color: colors.text.secondary, marginTop: 3 }}>
                    {fullScreenIntentAllowed === null
                      ? 'Checking Android access…'
                      : fullScreenIntentAllowed
                        ? 'Allowed. Android may still choose how the alert appears.'
                        : 'Not allowed. HomeAlone will use a heads-up notification when possible.'}
                  </Text>
                  {fullScreenIntentAllowed === false ? (
                    <Button style={{ marginTop: 8 }} onPress={openFullScreenIntentSettings}>
                      <Text>Open full-screen alert settings</Text>
                    </Button>
                  ) : null}
                </YStack>
                <YStack>
                  <Text style={{ fontSize: 15, fontWeight: '700', color: colors.text.primary }}>Precise probe timing</Text>
                  <Text style={{ fontSize: 13, color: colors.text.secondary, marginTop: 3 }}>
                    {exactAlarmAllowed === null
                      ? 'Checking Android access…'
                      : exactAlarmAllowed
                        ? 'Allowed. The silent activity probe can run closer to its scheduled time.'
                        : 'Not allowed. Android may delay the silent probe; the server alarm remains active.'}
                  </Text>
                  {exactAlarmAllowed === false ? (
                    <Button style={{ marginTop: 8 }} onPress={openExactAlarmSettings}>
                      <Text>Open precise alarm settings</Text>
                    </Button>
                  ) : null}
                </YStack>
                <Text style={{ fontSize: 12, color: colors.text.tertiary }}>
                  Battery controls, force-stop, and device-specific Android rules can still delay or stop background probes. The server alarm remains the fallback.
                </Text>
              </YStack>
            </AppCard>
          </AppCollapsibleSection>
        ) : null}

        {user?.isActive ? (
          <AppCard>
            <Text fontSize={15} color={colors.text.secondary}>
              App is active: check-in alerts are currently silenced while you use HomeAlone.
            </Text>
          </AppCard>
        ) : null}

        {/* DND Card */}
        <AppCollapsibleSection
          title="Do Not Disturb"
          subtitle="Temporarily silence all check-in alerts."
          defaultOpen={initialOpenSection === 'dnd'}
        >
          <AppCard>
            <XStack alignItems="center" justifyContent="space-between" paddingVertical={4}>
              <YStack>
                <Text fontSize={13} color={colors.text.tertiary} textTransform="uppercase" letterSpacing={0.8}>
                  Status
                </Text>
                <Text fontSize={34} fontWeight="900" color={settings.dnd ? colors.accent.warning : colors.accent.success}>
                  {settings.dnd ? 'On' : 'Off'}
                </Text>
                <Text fontSize={12} color={colors.text.secondary} marginTop={1}>
                  {settings.dnd ? 'Alerts silenced' : 'Check-ins active'}
                </Text>
              </YStack>
            <AppToggle
                checked={settings.dnd}
                onCheckedChange={(val) => updateSettingsPartial({ dnd: val, sleepTimezone: getDeviceTimezone() })}
              />
            </XStack>
            <Text fontSize={15} color={colors.text.tertiary} marginTop={8}>
              {dndStatusText}
            </Text>
          </AppCard>
        </AppCollapsibleSection>

        {Platform.OS === 'android' ? (
          <AppCollapsibleSection
            title="Call detection"
            subtitle="Recognise answered or outgoing calls as activity, so a call does not trigger a false alarm."
            defaultOpen={false}
          >
            <AppCard>
              <YStack paddingVertical={4}>
                <Text
                  fontSize={13}
                  color={colors.text.tertiary}
                  textTransform="uppercase"
                  letterSpacing={0.8}
                >
                  Status
                </Text>
                <Text
                  fontSize={28}
                  fontWeight="900"
                  color={callDetectionEnabled ? colors.accent.success : colors.accent.warning}
                >
                  {callDetectionEnabled === null
                    ? 'Checking…'
                    : callDetectionEnabled
                      ? 'Enabled'
                      : 'Not enabled'}
                </Text>
                <Text fontSize={14} lineHeight={20} color={colors.text.secondary} marginTop={4}>
                  {callDetectionEnabled
                    ? 'Answered and outgoing calls count as activity. HomeAlone does not record calls or listen to audio.'
                    : 'Without this, calls may not count as activity. You can enable it here or later in Android settings.'}
                </Text>
              </YStack>

              {!callDetectionEnabled ? (
                <Button
                  marginTop={12}
                  height={46}
                  borderRadius={12}
                  backgroundColor={colors.primary.base}
                  borderWidth={0}
                  disabled={callDetectionBusy}
                  opacity={callDetectionBusy ? 0.6 : 1}
                  onPress={handleEnableCallDetection}
                >
                  <Text fontSize={15} fontWeight="800" color="#FFFFFF">
                    {callDetectionBusy ? 'Requesting…' : 'Enable call detection'}
                  </Text>
                </Button>
              ) : null}
            </AppCard>
          </AppCollapsibleSection>
        ) : null}

        {loading ? (
          <Text fontSize={15} color={colors.text.secondary} textAlign="center" marginTop={16}>
            Loading settings...
          </Text>
        ) : (
          <>
            {/* Check-in Interval */}
            <AppCollapsibleSection
              title="Check-in interval"
              subtitle="How long after your last activity we should wait before checking in on you."
              defaultOpen={initialOpenSection === 'checkin-interval'}
            >
              <AppCard accent="primary">
                <XStack alignItems="center" justifyContent="space-between" paddingVertical={4}>
                  <Button
                    size="$3"
                    width={52}
                    height={52}
                    borderRadius={14}
                    backgroundColor={colors.bg.base}
                    borderWidth={1}
                    borderColor={colors.border}
                    disabled={CHECK_IN_OPTIONS.indexOf(settings.checkInTime) <= 0}
                    opacity={CHECK_IN_OPTIONS.indexOf(settings.checkInTime) <= 0 ? 0.4 : 1}
                    onPress={() => {
                      const idx = CHECK_IN_OPTIONS.indexOf(settings.checkInTime);
                      if (idx > 0) updateSettingsPartial({ checkInTime: CHECK_IN_OPTIONS[idx - 1] });
                    }}
                    paddingHorizontal={0}
                  >
                    <Text fontSize={24} fontWeight="700" color={colors.text.primary}>
                      {'\u2212'}
                    </Text>
                  </Button>

                  <YStack alignItems="center" flex={1}>
                    <Text fontSize={34} fontWeight="900" color={colors.primary.dark} textAlign="center">
                      {formatters.interval(settings.checkInTime)}
                    </Text>
                  </YStack>

                  <Button
                    size="$3"
                    width={52}
                    height={52}
                    borderRadius={14}
                    backgroundColor={colors.bg.base}
                    borderWidth={1}
                    borderColor={colors.border}
                    disabled={CHECK_IN_OPTIONS.indexOf(settings.checkInTime) >= CHECK_IN_OPTIONS.length - 1}
                    opacity={CHECK_IN_OPTIONS.indexOf(settings.checkInTime) >= CHECK_IN_OPTIONS.length - 1 ? 0.4 : 1}
                    onPress={() => {
                      const idx = CHECK_IN_OPTIONS.indexOf(settings.checkInTime);
                      if (idx < CHECK_IN_OPTIONS.length - 1) updateSettingsPartial({ checkInTime: CHECK_IN_OPTIONS[idx + 1] });
                    }}
                    paddingHorizontal={0}
                  >
                    <Text fontSize={24} fontWeight="700" color={colors.text.primary}>
                      {'+'}
                    </Text>
                  </Button>
                </XStack>
              </AppCard>
            </AppCollapsibleSection>

            {/* Emergency Countdown */}
            <AppCollapsibleSection
              title="Emergency countdown"
              subtitle="How long to wait for your response after a check-in before triggering emergency contacts."
              defaultOpen={initialOpenSection === 'countdown'}
            >
              <AppCard accent="warning">
                <XStack alignItems="center" justifyContent="space-between" paddingVertical={4}>
                  <Button
                    size="$3"
                    width={52}
                    height={52}
                    borderRadius={14}
                    backgroundColor={colors.bg.base}
                    borderWidth={1}
                    borderColor={colors.border}
                    disabled={COUNTDOWN_OPTIONS.indexOf(settings.countdownTime) <= 0}
                    opacity={COUNTDOWN_OPTIONS.indexOf(settings.countdownTime) <= 0 ? 0.4 : 1}
                    onPress={() => {
                      const idx = COUNTDOWN_OPTIONS.indexOf(settings.countdownTime);
                      if (idx > 0) updateSettingsPartial({ countdownTime: COUNTDOWN_OPTIONS[idx - 1] });
                    }}
                    paddingHorizontal={0}
                  >
                    <Text fontSize={24} fontWeight="700" color={colors.text.primary}>
                      {'\u2212'}
                    </Text>
                  </Button>

                  <YStack alignItems="center" flex={1}>
                    <Text fontSize={34} fontWeight="900" color={colors.secondary.dark} textAlign="center">
                      {formatters.countdown(settings.countdownTime)}
                    </Text>
                  </YStack>

                  <Button
                    size="$3"
                    width={52}
                    height={52}
                    borderRadius={14}
                    backgroundColor={colors.bg.base}
                    borderWidth={1}
                    borderColor={colors.border}
                    disabled={COUNTDOWN_OPTIONS.indexOf(settings.countdownTime) >= COUNTDOWN_OPTIONS.length - 1}
                    opacity={COUNTDOWN_OPTIONS.indexOf(settings.countdownTime) >= COUNTDOWN_OPTIONS.length - 1 ? 0.4 : 1}
                    onPress={() => {
                      const idx = COUNTDOWN_OPTIONS.indexOf(settings.countdownTime);
                      if (idx < COUNTDOWN_OPTIONS.length - 1) updateSettingsPartial({ countdownTime: COUNTDOWN_OPTIONS[idx + 1] });
                    }}
                    paddingHorizontal={0}
                  >
                    <Text fontSize={24} fontWeight="700" color={colors.text.primary}>
                      {'+'}
                    </Text>
                  </Button>
                </XStack>
              </AppCard>
            </AppCollapsibleSection>

            {/* Sleep Timer */}
            <AppCollapsibleSection
              title="Sleep timer"
              subtitle="Silence check-in alerts automatically while you usually sleep."
              defaultOpen={initialOpenSection === 'sleep'}
            >
              <AppCard accent="info">
                <XStack alignItems="center" justifyContent="space-between" marginBottom={12}>
                  <YStack flex={1} marginRight={12}>
                    <Text fontSize={17} fontWeight="600" color={colors.text.primary}>
                      Enable sleep timer
                    </Text>
                    <Text fontSize={13} color={colors.text.secondary} marginTop={2}>
                      Timezone: {settings.sleepTimezone}
                    </Text>
                  </YStack>
                  <AppToggle
                    checked={settings.sleepTimerEnabled}
                    onCheckedChange={(val) =>
                      updateSettingsPartial({
                        sleepTimerEnabled: val,
                        sleepTimezone: getDeviceTimezone(),
                      })
                    }
                  />
                </XStack>

                <XStack space={16}>
                  <YStack flex={1} alignItems="center">
                    <Text fontSize={15} fontWeight="600" color={colors.text.secondary} marginBottom={8}>
                      Sleep starts
                    </Text>
                    <XStack alignItems="center" space={8}>
                      <Button
                        size="$2"
                        width={40}
                        height={40}
                        borderRadius={10}
                        backgroundColor={colors.bg.base}
                        borderWidth={1}
                        borderColor={colors.border}
                        disabled={settings.sleepStartHour <= 0}
                        opacity={settings.sleepStartHour <= 0 ? 0.4 : 1}
                        onPress={() =>
                          updateSettingsPartial({
                            sleepStartHour: Math.max(0, settings.sleepStartHour - 1),
                            sleepTimezone: getDeviceTimezone(),
                          })
                        }
                        paddingHorizontal={0}
                      >
                        <Text fontSize={18} fontWeight="700" color={colors.text.primary}>
                          {'\u2212'}
                        </Text>
                      </Button>

                      <Text fontSize={22} fontWeight="700" color={colors.primary.base} minWidth={70} textAlign="center">
                        {formatHourLabel(settings.sleepStartHour)}
                      </Text>

                      <Button
                        size="$2"
                        width={40}
                        height={40}
                        borderRadius={10}
                        backgroundColor={colors.bg.base}
                        borderWidth={1}
                        borderColor={colors.border}
                        disabled={settings.sleepStartHour >= 23}
                        opacity={settings.sleepStartHour >= 23 ? 0.4 : 1}
                        onPress={() =>
                          updateSettingsPartial({
                            sleepStartHour: Math.min(23, settings.sleepStartHour + 1),
                            sleepTimezone: getDeviceTimezone(),
                          })
                        }
                        paddingHorizontal={0}
                      >
                        <Text fontSize={18} fontWeight="700" color={colors.text.primary}>
                          {'+'}
                        </Text>
                      </Button>
                    </XStack>
                  </YStack>

                  <YStack flex={1} alignItems="center">
                    <Text fontSize={15} fontWeight="600" color={colors.text.secondary} marginBottom={8}>
                      Sleep ends
                    </Text>
                    <XStack alignItems="center" space={8}>
                      <Button
                        size="$2"
                        width={40}
                        height={40}
                        borderRadius={10}
                        backgroundColor={colors.bg.base}
                        borderWidth={1}
                        borderColor={colors.border}
                        disabled={settings.sleepEndHour <= 0}
                        opacity={settings.sleepEndHour <= 0 ? 0.4 : 1}
                        onPress={() =>
                          updateSettingsPartial({
                            sleepEndHour: Math.max(0, settings.sleepEndHour - 1),
                            sleepTimezone: getDeviceTimezone(),
                          })
                        }
                        paddingHorizontal={0}
                      >
                        <Text fontSize={18} fontWeight="700" color={colors.text.primary}>
                          {'\u2212'}
                        </Text>
                      </Button>

                      <Text fontSize={22} fontWeight="700" color={colors.primary.base} minWidth={70} textAlign="center">
                        {formatHourLabel(settings.sleepEndHour)}
                      </Text>

                      <Button
                        size="$2"
                        width={40}
                        height={40}
                        borderRadius={10}
                        backgroundColor={colors.bg.base}
                        borderWidth={1}
                        borderColor={colors.border}
                        disabled={settings.sleepEndHour >= 23}
                        opacity={settings.sleepEndHour >= 23 ? 0.4 : 1}
                        onPress={() =>
                          updateSettingsPartial({
                            sleepEndHour: Math.min(23, settings.sleepEndHour + 1),
                            sleepTimezone: getDeviceTimezone(),
                          })
                        }
                        paddingHorizontal={0}
                      >
                        <Text fontSize={18} fontWeight="700" color={colors.text.primary}>
                          {'+'}
                        </Text>
                      </Button>
                    </XStack>
                  </YStack>
                </XStack>
              </AppCard>
            </AppCollapsibleSection>

            {/* Referral */}
            <AppCollapsibleSection
              title="Referral program"
              subtitle="Invite trusted friends and track your referral rewards."
              defaultOpen={initialOpenSection === 'referral'}
            >
            <AppCard accent={initialOpenSection === 'referral' ? 'warning' : 'info'}>
              <YStack space={12}>
                <YStack space={4}>
                  <Text fontSize={13} color={colors.text.tertiary} textTransform="uppercase" letterSpacing={0.8}>
                    Your referral code
                  </Text>
                  <Text fontSize={24} fontWeight="800" color={colors.primary.base}>
                    {referralLoading ? 'Loading…' : referralInfo?.code || 'Unavailable'}
                  </Text>
                  <Text fontSize={13} color={colors.text.secondary}>
                    Earn $10 credit for each successful paid referral.
                  </Text>
                </YStack>

                <XStack space={12}>
                  <YStack flex={1}>
                    <Text fontSize={12} color={colors.text.tertiary}>
                      Signups
                    </Text>
                    <Text fontSize={20} fontWeight="700" color={colors.text.primary}>
                      {referralInfo?.stats.signups || 0}
                    </Text>
                  </YStack>
                  <YStack flex={1}>
                    <Text fontSize={12} color={colors.text.tertiary}>
                      Conversions
                    </Text>
                    <Text fontSize={20} fontWeight="700" color={colors.text.primary}>
                      {referralInfo?.stats.conversions || 0}
                    </Text>
                  </YStack>
                  <YStack flex={1}>
                    <Text fontSize={12} color={colors.text.tertiary}>
                      Credits
                    </Text>
                    <Text fontSize={20} fontWeight="700" color={colors.secondary.dark}>
                      {formatMoney(referralInfo?.stats.rewardCents || 0)}
                    </Text>
                  </YStack>
                </XStack>

                <Button
                  height={46}
                  borderRadius={12}
                  backgroundColor={colors.primary.base}
                  borderWidth={0}
                  onPress={shareReferralCode}
                  disabled={!referralInfo?.code}
                  opacity={!referralInfo?.code ? 0.5 : 1}
                >
                  <Text fontSize={15} fontWeight="600" color="#FFFFFF">
                    Share referral code
                  </Text>
                </Button>

              </YStack>
            </AppCard>
            </AppCollapsibleSection>

            {/* How it works */}
            <AppSectionHeader title="How it works" />
            <AppCard>
              <YStack space={10}>
                {[
                  'If no activity is detected for the check-in interval, you will receive a notification asking if you are okay.',
                  'If you do not respond within the countdown window, your emergency contacts can be notified.',
                  'Manual DND silences alerts until you turn it off.',
                  'The sleep timer silences alerts automatically during your chosen sleep hours.',
                ].map((text, i) => (
                  <XStack key={i} gap={10} alignItems="flex-start">
                    <Text fontSize={15} color={colors.primary.base} fontWeight="700">
                      {i + 1}.
                    </Text>
                    <Text fontSize={15} color={colors.text.secondary} flex={1}>
                      {text}
                    </Text>
                  </XStack>
                ))}
              </YStack>
            </AppCard>
          </>
        )}
      </YStack>
    </ScrollView>
  );
};

export default SettingsTab;

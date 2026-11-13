import React, { useEffect, useState } from 'react';
import { Alert, Platform, ScrollView, TouchableOpacity } from 'react-native';
import { Button, Text, View, XStack, YStack } from 'tamagui';
import { useAuth } from '../../contexts/AuthContext';
import type { AuthUser } from '../../contexts/AuthContext';
import { usePayment } from '../../contexts/PaymentContext';
import { apiFetch } from '../../config/api';
import { colors } from '../../theme/colors';
import DashboardTab from '../dashboard/DashboardTab';
import SettingsTab from '../settings/SettingsTab';
import EmergencyContactsTab from '../settings/EmergencyContactsTab';
import SubscriptionScreen from '../subscription/SubscriptionScreen';
import ServicesTab from '../services/ServicesTab';
import ProductsTab from '../products/ProductsTab';
import RemindersTab from '../reminders/RemindersTab';
import HamburgerMenu from './HamburgerMenu';
import { requestCallStatePermissionOnboarding } from '../../services/callStatePermission';

type MainTabKey = 'dashboard' | 'emergency' | 'settings' | 'subscription' | 'services' | 'products' | 'reminders';

const EXPLAINER =
  'HomeAlone monitors your phone for unusual inactivity. This means that if you have an accident or a medical event and do not use your phone for longer than the check-in period you have set for yourself, HomeAlone will sound and show an alarm asking if you are ok. The alarm will display a countdown response time. If you do not press “I’m Ok” within your set response time, HomeAlone will automatically call, SMS, and email your nominated Emergency Contact with a message asking them to check on you. HomeAlone cannot guarantee that your Emergency Contact will respond or do anything, so we recommend that you inform your Emergency Contact and provide instructions on what you would like them to do if HomeAlone contacts them. We suggest that you ask your Emergency contact to first try and call you for a basic check-in. If you do not respond then we suggest that you ask your Emergency Contact to visit you physically (or arrange for someone else to).';

const DND_EXPLAINER =
  'You can click here at anytime if you have a meeting or doing something and do not want HomeAlone to monitor for a short period. After you finish, come back and set DND to off. If you forget, HomeAlone will automatically turn DND to off each morning.';

const REFERRAL_EXPLAINER =
  'For a limited number of users we offer you a chance to earn credits that are either used towards your HomeAlone App acct, or paid as cash. If you share the code shown here and the person you share with installs, creates a HomeAlone account adding your referral code during the process, and pays for an annual subscription, you will earn a credit of $10. You will continue earning this credit annually when they pay each year. Your unused credits will be shown here. To use or claim your credits you will receive a separate email with instructions.';

const FINAL_SETUP_COPY =
  'You are all set. Please leave HomeAlone running to ensure the most accurate monitoring. HomeAlone monitors your device usage throughout the day. Each time you lock or unlock your device and use apps registers as usage and actively resets the check-in alarm. Be aware that some apps may attempt to block HomeAlone from registering your activity. This is outside of the control of HomeAlone and we cannot know all the capabilities of all apps around the world that you may install on your device. HomeAlone provides our best efforts to keep you safe and contact your Emergency Contact in the event your device is considered as inactive for a period longer than the period you set as your check in time. If you believe there is a new app that disrupts HomeAlone monitoring accuracy, or there is some other problem with HomeAlone, or you have a new suggestion for an improvement with HomeAlone, please contact us at info@homealoneapp.com. We hope that your HomeAlone alarm is never heard, your Emergency Contact is never contacted, and that you live a long and happy life!';

const SETUP_PROMPTS: Record<number, string> = {
  5: 'Step 5: Tap the highlighted Check-in every card on the Home screen and choose how long HomeAlone should wait after your last activity. You can reset this anytime.',
  6: 'Step 6: Tap the highlighted Respond within card on the Home screen and choose how long you have to answer an alarm. You can reset this anytime.',
  7: 'Step 7.1: Tap the highlighted Emergency contact card on the Home screen to add someone you trust. Save sends test messages so they can confirm they agree.',
  8: 'Step 8: Tap the highlighted Sleep timer card on the Home screen and set your sleep hours. You can reset this anytime.',
  10: 'Step 10: Tap the highlighted Referral credit card on the Home screen to view your code and available credits.',
};

const SettingsPrompts: Record<number, string> = {
  5: 'Step 5: Set your check-in interval below. Once saved, you will return to Home and see the interval you chose.',
  6: 'Step 6: Set your response time below. Once saved, you will return to Home and see the response time you chose.',
  8: 'Step 8: Turn on the sleep timer and choose your sleep hours below. Once saved, you will return to Home.',
  10: REFERRAL_EXPLAINER,
};

const MainScreen: React.FC = () => {
  const { logout, user, token, updateUser } = useAuth();
  const {
    subscription,
    loading: paymentLoading,
    activateTestSubscription,
  } = usePayment();
  const [activeTab, setActiveTab] = useState<MainTabKey>('dashboard');
  const [settingsFocusSection, setSettingsFocusSection] = useState<string | undefined>(undefined);
  const [menuOpen, setMenuOpen] = useState(false);
  const [onboardingStep, setOnboardingStep] = useState(user?.onboardingStep ?? 13);
  const [showPaymentPrompt, setShowPaymentPrompt] = useState(false);
  const [startingMonitoring, setStartingMonitoring] = useState(false);

  const isOnboarding = user?.onboardingComplete === false;
  const step = Number.isInteger(onboardingStep) && onboardingStep >= 4 && onboardingStep <= 13
    ? onboardingStep
    : 4;
  const serviceActive = subscription?.serviceActive ?? user?.serviceActive ?? false;
  const needsSubscription = !paymentLoading && !serviceActive;

  useEffect(() => {
    if (user?.onboardingComplete === false && Number.isInteger(user.onboardingStep)) {
      setOnboardingStep(user.onboardingStep);
    }
  }, [user?.id, user?.onboardingComplete, user?.onboardingStep]);

  useEffect(() => {
    if (activeTab !== 'settings') {
      setSettingsFocusSection(undefined);
    }
  }, [activeTab]);

  const saveOnboardingStep = async (nextStep: number, returnToHome = true) => {
    if (!token) return false;
    try {
      const updated = await apiFetch<AuthUser>('/users/onboarding', {
        method: 'PUT',
        token,
        body: JSON.stringify({ step: nextStep }),
      });
      setOnboardingStep(updated.onboardingStep || nextStep);
      await updateUser({
        onboardingComplete: updated.onboardingComplete,
        onboardingStep: updated.onboardingStep || nextStep,
      });
      if (returnToHome) setActiveTab('dashboard');
      return true;
    } catch (error: any) {
      Alert.alert('Setup progress could not be saved', error?.message || 'Please try again.');
      return false;
    }
  };

  const completeOnboarding = async () => {
    if (!token) return;
    try {
      const updated = await apiFetch<AuthUser>('/users/onboarding', {
        method: 'PUT',
        token,
        body: JSON.stringify({ complete: true }),
      });
      await updateUser({
        onboardingComplete: updated.onboardingComplete,
        onboardingStep: updated.onboardingStep || 13,
      });
      setActiveTab('dashboard');
    } catch (error: any) {
      Alert.alert('Setup could not be completed', error?.message || 'Please try again.');
    }
  };

  const advanceFromExplainer = async () => {
    await saveOnboardingStep(5);
  };

  const handleSettingSaved = async (
    section: 'checkin-interval' | 'countdown' | 'sleep',
    value: string,
  ) => {
    const expectedStep: Record<number, string> = {
      5: 'checkin-interval',
      6: 'countdown',
      8: 'sleep',
    };
    if (!isOnboarding || expectedStep[step] !== section) return;

    const completedStep = step;
    if (await saveOnboardingStep(step + 1)) {
      Alert.alert(
        completedStep === 5 ? 'Check-in time saved' : completedStep === 6 ? 'Response time saved' : 'Sleep time saved',
        `You can reset this anytime. ${value}`,
      );
    }
  };

  const handleContactProceed = async () => {
    if (isOnboarding && step === 7 && await saveOnboardingStep(8)) {
      Alert.alert('Emergency contact saved', 'You can reset this anytime.');
    }
  };

  const handleContactDelete = async () => {
    if (isOnboarding && step === 7) {
      await saveOnboardingStep(7, false);
    }
  };

  const handleReferralReviewed = async () => {
    if (isOnboarding && step === 10) {
      await saveOnboardingStep(11);
    }
  };

  const handleStartMonitoring = async () => {
    setStartingMonitoring(true);
    try {
      // Ask once, at the moment monitoring is enabled. A denial never blocks
      // monitoring; it only reduces call coverage.
      if (Platform.OS === 'android') {
        const result = await requestCallStatePermissionOnboarding();
        if (result !== 'granted') {
          console.log(
            '[MainScreen] Call detection not enabled; monitoring continues with reduced call coverage',
          );
        }
      }

      // This is the project's existing no-checkout testing activation path.
      await activateTestSubscription('monthly');
      await saveOnboardingStep(13);
    } catch (error: any) {
      Alert.alert('Could not start monitoring', error?.message || 'Please try again.');
    } finally {
      setStartingMonitoring(false);
    }
  };

  const onboardingFocus = step === 5
    ? 'checkin-interval'
    : step === 6
      ? 'countdown'
      : step === 7
        ? 'emergency'
        : step === 8
          ? 'sleep'
          : step === 10
            ? 'referral'
            : undefined;

  const openTab = (tab: MainTabKey, focusSection?: string) => {
    if (tab === 'settings') {
      setSettingsFocusSection(focusSection || (isOnboarding ? onboardingFocus : undefined));
    }
    setActiveTab(tab);
  };

  const renderActiveTab = () => {
    switch (activeTab) {
      case 'dashboard':
        return (
          <DashboardTab
            onboardingPrompt={isOnboarding ? SETUP_PROMPTS[step] : undefined}
            highlightCard={isOnboarding ? onboardingFocus as 'checkin-interval' | 'countdown' | 'emergency' | 'sleep' | 'referral' : undefined}
            onNavigate={(tab, params) => openTab(tab as MainTabKey, params?.focusSection)}
          />
        );
      case 'emergency':
        return (
          <EmergencyContactsTab
            onOnboardingProceed={handleContactProceed}
            onOnboardingDelete={handleContactDelete}
          />
        );
      case 'settings':
        return (
          <SettingsTab
            initialOpenSection={settingsFocusSection}
            onboardingPrompt={isOnboarding ? SettingsPrompts[step] : undefined}
            onboardingContinueLabel={
              isOnboarding && step === 5
                ? 'Use this check-in interval'
                : isOnboarding && step === 6
                  ? 'Use this response time'
                  : isOnboarding && step === 8 && user?.sleepTimerEnabled
                    ? 'Use these sleep hours'
                    : undefined
            }
            onOnboardingSettingSaved={handleSettingSaved}
            onOnboardingReferralReviewed={isOnboarding && step === 10 ? handleReferralReviewed : undefined}
          />
        );
      case 'subscription':
        return <SubscriptionScreen />;
      case 'services':
        return <ServicesTab />;
      case 'products':
        return <ProductsTab />;
      case 'reminders':
        return <RemindersTab />;
      default:
        return <DashboardTab />;
    }
  };

  const renderOnboardingPage = () => {
    let title = '';
    let body = '';
    let buttonLabel = 'I Understand';
    let onPress: () => void = () => {};

    if (step === 4) {
      title = 'How HomeAlone works';
      body = EXPLAINER;
      onPress = () => { void advanceFromExplainer(); };
    } else if (step === 9) {
      title = 'Do Not Disturb';
      body = DND_EXPLAINER;
      onPress = () => { void saveOnboardingStep(10); };
    } else if (step === 11 && !showPaymentPrompt) {
      title = 'Finish setting up HomeAlone';
      body = FINAL_SETUP_COPY;
      onPress = () => setShowPaymentPrompt(true);
    } else if (step === 11) {
      title = 'Activate your account';
      body = 'The next screen would normally offer monthly or annual payment options and accept a referral or discount code. During the testing period, no payments are required. Continue to the testing setup to start monitoring.';
      buttonLabel = 'Proceed to payment';
      onPress = () => { void saveOnboardingStep(12); };
    } else if (step === 12) {
      title = 'Testing period';
      body = 'During the testing period no payments are required. Press “Start Monitoring Me Now” to complete the setup.';
      buttonLabel = startingMonitoring ? 'Starting…' : 'Start Monitoring Me Now';
      onPress = () => { void handleStartMonitoring(); };
    } else if (step === 13) {
      title = 'Well done. You are good to go.';
      body = 'Remember - do not shut HomeAlone down. The button below returns to the main screen; leave HomeAlone running in the background so monitoring can continue.';
      buttonLabel = 'Show main screen';
      onPress = () => { void completeOnboarding(); };
    }

    return (
      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ flexGrow: 1, justifyContent: 'center', padding: 20 }}>
        <YStack space={16} padding={20} backgroundColor={colors.bg.card} borderRadius={20}>
          <Text fontSize={13} fontWeight="800" color={colors.primary.base} textTransform="uppercase">
            Step {step} of 13
          </Text>
          <Text fontSize={27} lineHeight={34} fontWeight="900" color={colors.text.primary}>
            {title}
          </Text>
          <Text fontSize={16} lineHeight={25} color={colors.text.secondary}>
            {body}
          </Text>
          {step === 13 ? (
            <Text fontSize={14} lineHeight={21} color={colors.text.secondary}>
              HomeAlone checks device use and can alert your nominated contact if you do not answer. Some apps may affect activity detection. If you notice a problem or have a suggestion, contact info@homealoneapp.com.
            </Text>
          ) : null}
          <Button
            height={56}
            borderRadius={14}
            backgroundColor={colors.primary.base}
            borderWidth={0}
            onPress={onPress}
            disabled={startingMonitoring}
            opacity={startingMonitoring ? 0.6 : 1}
          >
            <Text fontSize={17} fontWeight="900" color="#FFFFFF">{buttonLabel}</Text>
          </Button>
        </YStack>
      </ScrollView>
    );
  };

  return (
    <View flex={1} backgroundColor={colors.bg.base}>
      <YStack
        marginHorizontal={12}
        marginTop={10}
        marginBottom={10}
        padding={18}
        backgroundColor={colors.primary.deep}
        borderRadius={20}
        overflow="hidden"
        style={{
          shadowColor: '#000',
          shadowOffset: { width: 0, height: 4 },
          shadowOpacity: 0.08,
          shadowRadius: 14,
          elevation: 3,
        }}
      >
        <XStack alignItems="center" justifyContent="space-between">
          <XStack alignItems="center" gap={8} flex={1}>
            <TouchableOpacity
              onPress={() => setMenuOpen(true)}
              activeOpacity={0.7}
              style={{ paddingRight: 4 }}
            >
              <Text fontSize={20} color="rgba(255,255,255,0.8)" fontWeight="700">{'\u2630'}</Text>
            </TouchableOpacity>
            <Text fontSize={18} fontWeight="900" color="#FFFFFF">HomeAlone</Text>
            <View
              backgroundColor={serviceActive ? 'rgba(95,158,122,0.18)' : 'rgba(233,155,74,0.18)'}
              borderRadius={20}
              paddingHorizontal={10}
              paddingVertical={4}
            >
              <Text
                fontSize={11}
                fontWeight="800"
                color={serviceActive ? colors.accent.success : colors.secondary.base}
                textTransform="uppercase"
              >
                {serviceActive ? 'Protected' : isOnboarding ? 'Setup' : 'Plan needed'}
              </Text>
            </View>
          </XStack>
          <Button
            size="$2"
            chromeless
            backgroundColor="rgba(255,255,255,0.08)"
            borderColor="rgba(255,255,255,0.08)"
            borderWidth={1}
            onPress={logout}
            width={36}
            height={36}
            borderRadius={10}
            paddingHorizontal={0}
          >
            <Text fontSize={15} fontWeight="900" color="rgba(255,255,255,0.7)">x</Text>
          </Button>
        </XStack>

        <XStack alignItems="center" gap={10} marginTop={14}>
          <View
            width={10}
            height={10}
            borderRadius={5}
            backgroundColor={serviceActive ? colors.accent.success : colors.secondary.base}
          />
          <Text fontSize={13} color="rgba(255,255,255,0.6)" fontWeight="600" flex={1}>
            {serviceActive ? 'All systems operational' : isOnboarding ? 'Complete setup to start monitoring' : 'Subscription required'}
          </Text>
          {subscription?.endDate && !isOnboarding ? (
            <TouchableOpacity onPress={() => setActiveTab('subscription')} activeOpacity={0.7} style={{ paddingLeft: 8 }}>
              <Text fontSize={11} color="rgba(255,255,255,0.5)" fontWeight="600">
                expiry {new Date(subscription.endDate).toLocaleDateString()}
              </Text>
            </TouchableOpacity>
          ) : null}
        </XStack>

        <Text fontSize={26} lineHeight={32} fontWeight="900" color="#FFFFFF" marginTop={3}>
          Good to see you, {user?.name || user?.username || 'there'}
        </Text>
        <Text fontSize={12} color="rgba(255,255,255,0.48)" marginTop={3}>
          {serviceActive ? 'Your safety monitoring is on.' : isOnboarding ? 'Let’s finish setting up your safety checks.' : 'Subscribe to keep your safety net active.'}
        </Text>
      </YStack>

      {isOnboarding && [4, 9, 11, 12, 13].includes(step) ? (
        <View flex={1}>{renderOnboardingPage()}</View>
      ) : needsSubscription && !isOnboarding ? (
        <View flex={1}><SubscriptionScreen /></View>
      ) : (
        <View flex={1}>{renderActiveTab()}</View>
      )}

      <HamburgerMenu
        visible={menuOpen}
        onClose={() => setMenuOpen(false)}
        onNavigate={key => {
          const tab = key as MainTabKey;
          openTab(tab, isOnboarding ? onboardingFocus : undefined);
        }}
      />
    </View>
  );
};

export default MainScreen;

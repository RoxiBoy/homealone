/**
 * @format
 */

import { AppRegistry } from 'react-native';
import messaging from '@react-native-firebase/messaging';
import notifee, { AndroidImportance, EventType } from '@notifee/react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import BackgroundFetch from 'react-native-background-fetch';
import App from './App';
import { name as appName } from './app.json';
import {
  CHECKIN_NOTIFICATION_ID,
  showFullScreenCheckInAlert,
  clearFullScreenCheckInAlert,
} from './src/services/fullScreenCheckIn';
import { activityResetHeadlessTask, runAlarmInCallCheck } from './src/services/activityResetWorker';
import { acknowledgeCheckInPrompt } from './src/services/checkInPrompt';
import { scheduleNextCheckInProbe } from './src/services/activityResetWorker';

const PENDING_CHECKIN_KEY = '@homealone/pendingCheckin';
const REMINDER_CHANNEL_ID = 'reminder-alerts';

async function displayReminderNotification(data = {}) {
  try {
    await notifee.createChannel({
      id: REMINDER_CHANNEL_ID,
      name: 'Reminder Alerts',
      description: 'Medication and appointment reminders',
      importance: AndroidImportance.DEFAULT,
    });

    await notifee.displayNotification({
      title: typeof data.title === 'string' ? data.title : 'Reminder',
      body: typeof data.body === 'string' ? data.body : '',
      data: {
        type: 'reminder',
        reminderType: data.reminderType || '',
        context: data.context || '',
      },
      android: {
        channelId: REMINDER_CHANNEL_ID,
        smallIcon: 'ic_notification',
        pressAction: { id: 'default' },
      },
    });
  } catch (error) {
    console.log('[index][bg-message] failed to display reminder notification', error);
  }
}

messaging().setBackgroundMessageHandler(async remoteMessage => {
  const type = remoteMessage?.data?.type;
  console.log(
    '[index][bg-message] received',
    JSON.stringify({
      type,
      hasNotification: !!remoteMessage?.notification,
      data: remoteMessage?.data || {},
    }),
  );
  if (type === 'checkin') {
    if (typeof remoteMessage?.data?.nextCheckInAt === 'string' && remoteMessage.data.nextCheckInAt) {
      await scheduleNextCheckInProbe(remoteMessage.data.nextCheckInAt);
    }
    // Re-check recent usage in the headless path too, before alarming. This
    // closes the final probe-to-push blind spot when Android has killed the UI.
    const activityResult = await runAlarmInCallCheck({
      sessionStartedAt: remoteMessage?.data?.sessionCreatedAt,
    });
    if (activityResult.resetSent) {
      await clearFullScreenCheckInAlert();
      await AsyncStorage.removeItem(PENDING_CHECKIN_KEY);
      console.log('[index][bg-message] recent activity resolved the check-in');
      return;
    }
    await AsyncStorage.setItem(
      PENDING_CHECKIN_KEY,
      JSON.stringify({ timestamp: Date.now() }),
    );
    const alarmRingSeconds = Number(remoteMessage?.data?.alarmRingSeconds);
    const alarmRingMs = Number.isFinite(alarmRingSeconds)
      ? alarmRingSeconds * 1000
      : undefined;
    await showFullScreenCheckInAlert(remoteMessage?.data?.sessionId, { alarmRingMs });
    if (typeof remoteMessage?.data?.sessionId === 'string') {
      try {
        const acknowledgement = await acknowledgeCheckInPrompt(remoteMessage.data.sessionId);
        if (acknowledgement.state !== 'pending') {
          await clearFullScreenCheckInAlert();
          await AsyncStorage.removeItem(PENDING_CHECKIN_KEY);
          console.log('[index][bg-message] suppressed stale check-in notification');
          return;
        }
      } catch (error) {
        console.log('[index][bg-message] prompt delivery acknowledgement failed', error?.message || error);
      }
    }
    console.log('[index][bg-message] local full-screen check-in alert displayed');
    return;
  }

  if (type === 'reminder') {
    await displayReminderNotification(remoteMessage?.data || {});
    console.log('[index][bg-message] local reminder notification displayed');
  }
});

notifee.onBackgroundEvent(async ({ type, detail }) => {
  console.log(
    '[index][notifee-bg-event]',
    JSON.stringify({
      type,
      notificationId: detail.notification?.id || '',
      payloadType: detail.notification?.data?.type || '',
    }),
  );
  if (type === EventType.PRESS && detail.notification?.data?.type === 'checkin') {
    await notifee.cancelNotification(CHECKIN_NOTIFICATION_ID);
    await AsyncStorage.setItem(
      PENDING_CHECKIN_KEY,
      JSON.stringify({ timestamp: Date.now() }),
    );
    console.log('[index][notifee-bg-event] canceled check-in notification after press');
  }
});

BackgroundFetch.registerHeadlessTask(activityResetHeadlessTask);

AppRegistry.registerComponent(appName, () => App);

import AsyncStorage from '@react-native-async-storage/async-storage';
import { PermissionsAndroid, Platform } from 'react-native';
import { getCurrentCallState } from './usageStats';

const CALL_STATE_PROMPTED_KEY = '@homealone/call-state-prompted';
const CALL_STATE_PERMISSION = PermissionsAndroid.PERMISSIONS.READ_PHONE_STATE;

export type CallStatePermissionResult =
  | 'granted'
  | 'denied'
  | 'never_ask_again'
  | 'unavailable';

export async function hasCallStatePermission(): Promise<boolean> {
  if (Platform.OS !== 'android') return false;
  try {
    return await PermissionsAndroid.check(CALL_STATE_PERMISSION);
  } catch (error) {
    console.log('[callStatePermission] check failed', error);
    return false;
  }
}

async function request(): Promise<CallStatePermissionResult> {
  try {
    const result = await PermissionsAndroid.request(CALL_STATE_PERMISSION, {
      title: 'Allow call detection?',
      message:
        'HomeAlone uses call status to recognise that you are actively using your phone, so a call does not trigger a false alarm. It does not record calls or listen to audio.',
      buttonPositive: 'Allow',
      buttonNegative: 'Not now',
    });

    if (result === PermissionsAndroid.RESULTS.GRANTED) {
      // Touch the native module so the call-state listener registers now that
      // permission exists (the native module may have initialized before the
      // grant).
      void getCurrentCallState();
      return 'granted';
    }
    if (result === PermissionsAndroid.RESULTS.NEVER_ASK_AGAIN) return 'never_ask_again';
    return 'denied';
  } catch (error) {
    console.log('[callStatePermission] request failed', error);
    return 'denied';
  }
}

/**
 * Onboarding prompt. It only ever asks once: after a denial the user can enable
 * call detection later from Settings, which is an explicit action.
 */
export async function requestCallStatePermissionOnboarding(): Promise<CallStatePermissionResult> {
  if (Platform.OS !== 'android') return 'unavailable';
  if (await hasCallStatePermission()) return 'granted';

  const prompted = await AsyncStorage.getItem(CALL_STATE_PROMPTED_KEY);
  if (prompted === '1') {
    return 'denied';
  }

  await AsyncStorage.setItem(CALL_STATE_PROMPTED_KEY, '1');
  return request();
}

/**
 * Explicit request from Settings. The user deliberately tapped "Enable", so
 * this is allowed even after an earlier denial.
 */
export async function requestCallStatePermissionFromSettings(): Promise<CallStatePermissionResult> {
  if (Platform.OS !== 'android') return 'unavailable';
  if (await hasCallStatePermission()) return 'granted';
  await AsyncStorage.setItem(CALL_STATE_PROMPTED_KEY, '1');
  return request();
}
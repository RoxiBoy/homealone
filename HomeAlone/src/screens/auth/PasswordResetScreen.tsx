import React, { useState } from 'react';
import { Alert, View as NativeView } from 'react-native';
import { Button, Input, Text, View, YStack } from 'tamagui';
import { apiFetch } from '../../config/api';
import { colors } from '../../theme/colors';

type PasswordResetScreenProps = {
  onBackToLogin: () => void;
};

const PASSWORD_HINT =
  'Use at least 8 characters with an uppercase letter, lowercase letter, number, and special character.';

function isValidPassword(value: string) {
  return value.length >= 8 && /[A-Z]/.test(value) && /[a-z]/.test(value) && /\d/.test(value) && /[^A-Za-z0-9]/.test(value);
}

const PasswordResetScreen: React.FC<PasswordResetScreenProps> = ({ onBackToLogin }) => {
  const [email, setEmail] = useState('');
  const [code, setCode] = useState('');
  const [password, setPassword] = useState('');
  const [codeRequested, setCodeRequested] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const requestCode = async () => {
    setError(null);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
      setError('Enter the email address on your HomeAlone account.');
      return;
    }

    setBusy(true);
    try {
      const response = await apiFetch<{ message: string }>('/auth/password-reset/request', {
        method: 'POST',
        body: JSON.stringify({ email: email.trim().toLowerCase() }),
      });
      setCodeRequested(true);
      Alert.alert('Check your email', response.message);
    } catch (e: any) {
      setError(e?.message || 'Could not request a reset code. Try again shortly.');
    } finally {
      setBusy(false);
    }
  };

  const resetPassword = async () => {
    setError(null);
    if (!/^\d{6}$/.test(code.trim())) {
      setError('Enter the six-digit code from your email.');
      return;
    }
    if (!isValidPassword(password)) {
      setError(PASSWORD_HINT);
      return;
    }

    setBusy(true);
    try {
      const response = await apiFetch<{ message: string }>('/auth/password-reset/confirm', {
        method: 'POST',
        body: JSON.stringify({
          email: email.trim().toLowerCase(),
          code: code.trim(),
          password,
        }),
      });
      Alert.alert('Password updated', response.message, [{ text: 'Back to login', onPress: onBackToLogin }]);
    } catch (e: any) {
      setError(e?.message || 'Could not reset the password. Check the code and try again.');
    } finally {
      setBusy(false);
    }
  };

  const inputProps = {
    color: colors.text.primary,
    placeholderTextColor: colors.text.tertiary,
    height: 54 as const,
    borderRadius: 12 as const,
    fontSize: 17 as const,
    borderWidth: 1 as const,
    borderColor: colors.border,
    paddingHorizontal: 16 as const,
    backgroundColor: colors.bg.card,
  };

  return (
    <NativeView style={{ flex: 1 }}>
      <View flex={1} padding={24} justifyContent="center" backgroundColor={colors.bg.base}>
        <YStack space={16}>
          <Text fontSize={34} fontWeight="900" color={colors.primary.dark} textAlign="center">
            Reset password
          </Text>
          <Text fontSize={15} lineHeight={22} color={colors.text.secondary}>
            Request a short-lived code by email, then choose a new password.
          </Text>
          {error ? (
            <View backgroundColor="#F5EDE0" borderRadius={10} padding={12} borderWidth={1} borderColor="#E8DCC8">
              <Text fontSize={14} color={colors.accent.warning}>{error}</Text>
            </View>
          ) : null}

          <Input
            placeholder="Email address"
            value={email}
            onChangeText={setEmail}
            autoCapitalize="none"
            autoCorrect={false}
            keyboardType="email-address"
            textContentType="emailAddress"
            autoComplete="email"
            {...inputProps}
          />

          {!codeRequested ? (
            <Button
              height={54}
              borderRadius={14}
              backgroundColor={colors.primary.base}
              borderWidth={0}
              disabled={busy}
              opacity={busy ? 0.6 : 1}
              onPress={requestCode}
            >
              <Text fontSize={17} fontWeight="900" color="#FFFFFF">
                {busy ? 'Sending…' : 'Send reset code'}
              </Text>
            </Button>
          ) : (
            <>
              <Input
                placeholder="Six-digit code"
                value={code}
                onChangeText={text => setCode(text.replace(/[^0-9]/g, '').slice(0, 6))}
                keyboardType="number-pad"
                autoComplete="one-time-code"
                maxLength={6}
                {...inputProps}
              />
              <Input
                placeholder="New password"
                value={password}
                onChangeText={setPassword}
                secureTextEntry
                textContentType="newPassword"
                autoComplete="new-password"
                {...inputProps}
              />
              <Text fontSize={13} lineHeight={18} color={colors.text.tertiary}>{PASSWORD_HINT}</Text>
              <Button
                height={54}
                borderRadius={14}
                backgroundColor={colors.primary.base}
                borderWidth={0}
                disabled={busy}
                opacity={busy ? 0.6 : 1}
                onPress={resetPassword}
              >
                <Text fontSize={17} fontWeight="900" color="#FFFFFF">
                  {busy ? 'Updating…' : 'Update password'}
                </Text>
              </Button>
              <Button chromeless onPress={requestCode} disabled={busy}>
                <Text fontSize={14} fontWeight="700" color={colors.primary.base}>Send a new code</Text>
              </Button>
            </>
          )}

          <Button
            height={50}
            borderRadius={14}
            backgroundColor="transparent"
            borderWidth={1}
            borderColor={colors.border}
            onPress={onBackToLogin}
          >
            <Text fontSize={16} fontWeight="800" color={colors.text.primary}>Back to login</Text>
          </Button>
        </YStack>
      </View>
    </NativeView>
  );
};

export default PasswordResetScreen;

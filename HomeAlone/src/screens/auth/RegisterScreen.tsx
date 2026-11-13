import React, { useState } from 'react';
import { ScrollView, TouchableOpacity } from 'react-native';
import { Text, Input, Button, View, YStack, XStack } from 'tamagui';
import { RegisterPayload, useAuth } from '../../contexts/AuthContext';
import { colors } from '../../theme/colors';

export type RegisterScreenProps = {
  onSwitchToLogin: () => void;
};

const PASSWORD_HINT =
  'Use at least 8 characters with an uppercase letter, lowercase letter, number, and special character.';

function isValidPassword(value: string) {
  return value.length >= 8 && /[A-Z]/.test(value) && /[a-z]/.test(value) && /\d/.test(value) && /[^A-Za-z0-9]/.test(value);
}

const RegisterScreen: React.FC<RegisterScreenProps> = ({ onSwitchToLogin }) => {
  const { register, loading } = useAuth();
  const [step, setStep] = useState<1 | 2>(1);
  const [form, setForm] = useState<RegisterPayload>({
    password: '',
    name: '',
    email: '',
    phone: '',
    age: 0,
  });
  const [error, setError] = useState<string | null>(null);
  const [termsAccepted, setTermsAccepted] = useState(false);

  const updateField = <K extends keyof RegisterPayload>(key: K, value: RegisterPayload[K]) => {
    setForm(prev => ({ ...prev, [key]: value }));
  };

  const continueToDetails = () => {
    setError(null);
    const email = form.email.trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      setError('Enter a valid email address.');
      return;
    }
    if (!isValidPassword(form.password)) {
      setError(PASSWORD_HINT);
      return;
    }
    setStep(2);
  };

  const handleRegister = async () => {
    setError(null);
    if (!form.name.trim() || !form.phone.trim() || !form.age || form.age <= 0) {
      setError('Please fill in your name, phone, and age.');
      return;
    }

    if (!termsAccepted) {
      setError('Please accept the testing notice to create an account.');
      return;
    }

    try {
      await register({
        ...form,
        email: form.email.trim().toLowerCase(),
        name: form.name.trim(),
        phone: form.phone.trim(),
      });
    } catch (e: any) {
      setError(e?.message || 'Failed to register');
    }
  };

  const inputProps = {
    color: colors.text.primary,
    placeholderTextColor: colors.text.tertiary,
    height: 58 as const,
    borderRadius: 12 as const,
    fontSize: 18 as const,
    borderWidth: 1 as const,
    borderColor: colors.border,
    paddingHorizontal: 16 as const,
    backgroundColor: colors.bg.card,
  };

  return (
    <ScrollView flex={1} backgroundColor={colors.bg.base} keyboardShouldPersistTaps="handled">
      <YStack space={16} padding={24} marginTop={18}>
        <YStack space={4} alignItems="center" marginBottom={8}>
          <Text fontSize={38} fontWeight="900" color={colors.primary.dark}>
            HomeAlone
          </Text>
          <Text fontSize={18} color={colors.text.secondary}>
            A gentle safety check-in app
          </Text>
        </YStack>

        <Text fontSize={13} fontWeight="800" color={colors.primary.base} textTransform="uppercase">
          Step {step === 1 ? '2' : '3'} of setup
        </Text>
        <Text fontSize={24} fontWeight="900" color={colors.text.primary}>
          {step === 1 ? 'Create your account' : 'Your personal details'}
        </Text>
        <Text fontSize={14} lineHeight={20} color={colors.text.secondary}>
          {step === 1
            ? 'Use your email address as your HomeAlone user ID.'
            : 'These details help HomeAlone identify you in emergency messages.'}
        </Text>

        {error ? (
          <View backgroundColor="#F5EDE0" borderRadius={10} padding={12} borderWidth={1} borderColor="#E8DCC8">
            <Text fontSize={14} color={colors.accent.warning}>
              {error}
            </Text>
          </View>
        ) : null}

        {step === 1 ? (
          <>
            <Input
              placeholder="Email / user ID"
              value={form.email}
              onChangeText={text => updateField('email', text)}
              autoCapitalize="none"
              autoCorrect={false}
              keyboardType="email-address"
              textContentType="emailAddress"
              autoComplete="email"
              {...inputProps}
            />
            <Input
              placeholder="Password"
              value={form.password}
              onChangeText={text => updateField('password', text)}
              secureTextEntry
              textContentType="newPassword"
              autoComplete="new-password"
              {...inputProps}
            />
            <Text fontSize={13} lineHeight={18} color={colors.text.tertiary}>
              {PASSWORD_HINT}
            </Text>
            <Button
              height={58}
              borderRadius={14}
              backgroundColor={colors.primary.base}
              borderWidth={0}
              onPress={continueToDetails}
            >
              <Text fontSize={19} fontWeight="900" color="#FFFFFF">Next</Text>
            </Button>
          </>
        ) : (
          <>
            <Input
              placeholder="Full name"
              value={form.name}
              onChangeText={text => updateField('name', text)}
              autoCapitalize="words"
              {...inputProps}
            />
            <Input
              placeholder="Phone"
              value={form.phone}
              onChangeText={text => updateField('phone', text)}
              keyboardType="phone-pad"
              {...inputProps}
            />
            <Input
              placeholder="Age"
              value={form.age ? String(form.age) : ''}
              onChangeText={text => {
                const numeric = Number(text.replace(/[^0-9]/g, ''));
                updateField('age', Number.isNaN(numeric) ? 0 : numeric);
              }}
              keyboardType="number-pad"
              {...inputProps}
            />

            <TouchableOpacity
              activeOpacity={0.7}
              onPress={() => setTermsAccepted(prev => !prev)}
              style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 10 }}
            >
              <View
                width={24}
                height={24}
                borderRadius={6}
                borderWidth={2}
                borderColor={termsAccepted ? colors.primary.base : colors.border}
                backgroundColor={termsAccepted ? colors.primary.base : 'transparent'}
                alignItems="center"
                justifyContent="center"
                marginTop={2}
              >
                {termsAccepted ? <Text fontSize={14} fontWeight="900" color="#FFFFFF">{'\u2713'}</Text> : null}
              </View>
              <Text fontSize={13} lineHeight={18} color={colors.text.secondary} flex={1}>
                I understand that HomeAlone is in testing and will not rely on it completely at this time.
              </Text>
            </TouchableOpacity>

            <Button
              height={58}
              borderRadius={14}
              backgroundColor={colors.primary.base}
              borderWidth={0}
              onPress={handleRegister}
              disabled={loading || !termsAccepted}
              opacity={loading || !termsAccepted ? 0.6 : 1}
            >
              <Text fontSize={19} fontWeight="900" color="#FFFFFF">
                {loading ? 'Creating account…' : 'Create account'}
              </Text>
            </Button>

            <Button
              height={52}
              borderRadius={14}
              backgroundColor="transparent"
              borderWidth={1}
              borderColor={colors.border}
              onPress={() => {
                setStep(1);
                setError(null);
              }}
            >
              <Text fontSize={16} fontWeight="800" color={colors.text.primary}>Back</Text>
            </Button>
          </>
        )}

        <XStack justifyContent="center" alignItems="center" space={4}>
          <Text fontSize={14} color={colors.text.secondary}>Already have an account?</Text>
          <Button chromeless paddingHorizontal={4} onPress={onSwitchToLogin}>
            <Text fontSize={14} fontWeight="800" color={colors.primary.base}>Log in</Text>
          </Button>
        </XStack>
      </YStack>
    </ScrollView>
  );
};

export default RegisterScreen;

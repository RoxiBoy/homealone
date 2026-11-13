const PASSWORD_POLICY_MESSAGE =
  'Password must be at least 8 characters and include an uppercase letter, lowercase letter, number, and special character.';

function isValidPassword(password) {
  return (
    typeof password === 'string' &&
    password.length >= 8 &&
    /[A-Z]/.test(password) &&
    /[a-z]/.test(password) &&
    /\d/.test(password) &&
    /[^A-Za-z0-9]/.test(password)
  );
}

module.exports = {
  PASSWORD_POLICY_MESSAGE,
  isValidPassword,
};

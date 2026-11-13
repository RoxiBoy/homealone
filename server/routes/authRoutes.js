const express = require('express');
const router = express.Router();
const authController = require('../controllers/authController');
const authMiddleware = require('../middleware/auth');

// Register a new user
router.post('/register', authController.register);

// Login user
router.post('/login', authController.login);

// Password reset codes are short-lived, single-use, and emailed to the account address.
router.post('/password-reset/request', authController.requestPasswordReset);
router.post('/password-reset/confirm', authController.confirmPasswordReset);

// Logout user (accepts a signed expired token so cleanup still succeeds)
router.post('/logout', authMiddleware.allowExpired, authController.logout);

module.exports = router;

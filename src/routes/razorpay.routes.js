const express = require('express');
const { authenticate, authorize } = require('../middleware/auth');
const { requireTenantContext } = require('../middleware/tenant');
const razorpayController = require('../controllers/razorpay.controller');

const router = express.Router();

// Public webhook endpoint (signature verified inside controller via X-Razorpay-Signature)
router.post('/webhook', razorpayController.handleWebhook);

// Authenticated endpoints
router.get('/config', authenticate, razorpayController.getConfig);
router.post('/create-order', authenticate, requireTenantContext, razorpayController.createOrder);
router.post('/verify', authenticate, requireTenantContext, razorpayController.verifyPayment);
router.post('/failed', authenticate, requireTenantContext, razorpayController.recordFailure);
router.get('/status/:orderId', authenticate, requireTenantContext, razorpayController.getOrderStatus);

// Society Bank & Razorpay Route Payouts + Admin/Treasurer Collection Tracker
router.get(
  '/society-bank',
  authenticate,
  requireTenantContext,
  authorize('ADMIN', 'TREASURER', 'COMMITTEE', 'PLATFORM_ADMIN'),
  razorpayController.getSocietyBank
);
router.put(
  '/society-bank',
  authenticate,
  requireTenantContext,
  authorize('ADMIN', 'TREASURER', 'PLATFORM_ADMIN'),
  razorpayController.updateSocietyBank
);
router.post(
  '/provision-route',
  authenticate,
  requireTenantContext,
  authorize('ADMIN', 'TREASURER', 'PLATFORM_ADMIN'),
  razorpayController.provisionRouteAccount
);
router.get(
  '/sync-route-status',
  authenticate,
  requireTenantContext,
  authorize('ADMIN', 'TREASURER', 'COMMITTEE', 'PLATFORM_ADMIN'),
  razorpayController.syncRouteStatus
);
router.get(
  '/collection-tracker',
  authenticate,
  requireTenantContext,
  authorize('ADMIN', 'TREASURER', 'COMMITTEE', 'MAKER', 'CHECKER', 'PLATFORM_ADMIN'),
  razorpayController.getCollectionTracker
);

// Platform Subscription Payments (Tenant Society -> AapkiSociety Main Account)
router.post(
  '/subscription/create-order',
  authenticate,
  authorize('ADMIN', 'TREASURER', 'PLATFORM_ADMIN'),
  razorpayController.createSubscriptionOrder
);
router.post(
  '/subscription/verify',
  authenticate,
  authorize('ADMIN', 'TREASURER', 'PLATFORM_ADMIN'),
  razorpayController.verifySubscriptionPayment
);
router.get(
  '/subscription/payments',
  authenticate,
  authorize('ADMIN', 'TREASURER', 'PLATFORM_ADMIN'),
  razorpayController.getSubscriptionPayments
);

module.exports = router;

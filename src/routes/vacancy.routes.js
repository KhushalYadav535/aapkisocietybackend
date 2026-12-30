const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const { authenticate, authorize } = require('../middleware/auth');
const { requireTenantContext } = require('../middleware/tenant');
const vacancyCtrl = require('../controllers/vacancy.controller');

const uploadDir = path.join(__dirname, '../../uploads/vacancy');
if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });
const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, uploadDir),
    filename: (_req, file, cb) => cb(null, `${Date.now()}-${file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_')}`),
  }),
  limits: { fileSize: 5 * 1024 * 1024 },
});

const router = express.Router();

router.use(authenticate);
router.use(requireTenantContext);

// Units, Policy & Supporting Doc Upload
router.get('/me/units', vacancyCtrl.getMyUnits);
router.post('/upload-doc', upload.single('file'), vacancyCtrl.uploadSupportingDoc);
router.post('/admin/run-reminders', authorize('ADMIN', 'TREASURER', 'COMMITTEE', 'PLATFORM_ADMIN'), vacancyCtrl.triggerReminders);
router.get('/policy', vacancyCtrl.getPolicy);
router.post('/policy', authorize('ADMIN', 'PLATFORM_ADMIN'), vacancyCtrl.createPolicyVersion);
router.put('/billing-heads/:id', authorize('ADMIN', 'TREASURER', 'PLATFORM_ADMIN'), vacancyCtrl.updateBillingHeadVacancyConfig);

// Requests Lifecycle
router.get('/requests', vacancyCtrl.listRequests);
router.post('/requests', vacancyCtrl.submitRequest);
router.get('/requests/:id', vacancyCtrl.getRequestById);
router.patch('/requests/:id', vacancyCtrl.amendRequest);
router.post('/requests/:id/approve', authorize('ADMIN', 'TREASURER', 'COMMITTEE', 'SECRETARY', 'PLATFORM_ADMIN'), vacancyCtrl.approveRequest);
router.post('/requests/:id/reject', authorize('ADMIN', 'TREASURER', 'COMMITTEE', 'SECRETARY', 'PLATFORM_ADMIN'), vacancyCtrl.rejectRequest);
router.post('/requests/:id/need-info', authorize('ADMIN', 'TREASURER', 'COMMITTEE', 'SECRETARY', 'PLATFORM_ADMIN'), vacancyCtrl.requestNeedInfo);
router.post('/requests/:id/cancel', vacancyCtrl.cancelRequest);
router.post('/requests/:id/extension', vacancyCtrl.handleExtension);
router.post('/requests/:id/return', vacancyCtrl.recordReturn);

// Admin Dashboard, Reports & Billing Integration
router.get('/admin/dashboard', authorize('ADMIN', 'TREASURER', 'COMMITTEE', 'SECRETARY', 'MAKER', 'CHECKER', 'PLATFORM_ADMIN'), vacancyCtrl.getAdminDashboard);
router.get('/admin/reports', authorize('ADMIN', 'TREASURER', 'COMMITTEE', 'SECRETARY', 'MAKER', 'CHECKER', 'PLATFORM_ADMIN'), vacancyCtrl.getReports);
router.post('/billing/preview', authorize('ADMIN', 'TREASURER', 'MAKER', 'CHECKER', 'PLATFORM_ADMIN'), vacancyCtrl.previewVacancyBilling);
router.post('/billing/commit', authorize('ADMIN', 'TREASURER', 'MAKER', 'PLATFORM_ADMIN'), vacancyCtrl.commitVacancyBilling);
router.get('/billing/:invoiceId/adjustments', vacancyCtrl.getInvoiceVacancyAdjustments);

module.exports = router;

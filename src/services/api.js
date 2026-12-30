import axios from 'axios';
import { isSessionExpiredError, markSessionExpired } from '../utils/sessionExpiry';
import { fetchArtworks, fetchArtwork, submitRequest } from './storefront';

const API_BASE_URL = `${process.env.REACT_APP_API_URL || 'http://localhost:5000'}/api`;

// Create axios instance
const api = axios.create({
  baseURL: API_BASE_URL,
});

// Add auth token to requests
api.interceptors.request.use((config) => {
  const token = localStorage.getItem('authToken');
  if (token) {
    config.headers.Authorization = `Bearer ${token}`;
  }
  return config;
});

// Gate 3A: an expired/invalid admin token clears the stale session and sends the admin back to the login
// page with a clear notice, instead of leaving every admin screen failing with an unexplained error.
api.interceptors.response.use(
  (response) => response,
  (error) => {
    let stored = null;
    try { stored = JSON.parse(localStorage.getItem('user')); } catch { /* no readable sign-in */ }
    if (isSessionExpiredError(error, stored) && localStorage.getItem('authToken')) {
      localStorage.removeItem('authToken');
      localStorage.removeItem('user');
      markSessionExpired();
      const path = window.location.pathname;
      if (path.startsWith('/ckk-secure-admin') && path !== '/ckk-secure-admin') {
        window.location.assign('/ckk-secure-admin');
      }
    }
    return Promise.reject(error);
  }
);

// Authentication
export const authAPI = {
  login: async (username, password) => {
    const response = await api.post('/auth/login', { username, password });
    return response.data;
  },
  
  verify: async () => {
    // A server that never answers is treated like one that cannot be reached: the screen then offers to try again.
    const response = await api.get('/auth/verify', { timeout: 20000 });
    return response.data;
  },
  
  logout: () => {
    localStorage.removeItem('authToken');
    localStorage.removeItem('user');
  }
};

// Artworks
export const artworksAPI = {
  // What a visitor may be shown depends on the access location, so these go through the storefront calls.
  getAll: () => fetchArtworks(),

  getById: (id) => fetchArtwork(id),
  
  create: async (formData) => {
    const response = await api.post('/artworks', formData, {
      headers: { 'Content-Type': 'multipart/form-data' }
    });
    return response.data;
  },
  
  update: async (id, formData) => {
    const response = await api.put(`/artworks/${id}`, formData, {
      headers: { 'Content-Type': 'multipart/form-data' }
    });
    return response.data;
  },
  
  delete: async (id) => {
    const response = await api.delete(`/artworks/${id}`);
    return response.data;
  },

  // Admin-only: returns all artworks regardless of status, with COMPLETE admin fields (show_on_website,
  // stable size ids, …). Admin edit forms must load from this — the public getAll() deliberately omits
  // show_on_website and must never populate an edit form (CP2.6).
  getAllAdmin: async () => {
    const response = await api.get('/admin/artworks');
    return response.data;
  },

  updateStatus: async (id, status, overrideNoInventory = false) => {
    const body = { status };
    if (overrideNoInventory) body.override_no_inventory = true;
    const response = await api.patch(`/admin/artworks/${id}/status`, body);
    return response.data;
  },

  updatePrice: async (id, priceUsd, fxRateUsed = null, multiplierUsed = null) => {
    const body = { price_usd: priceUsd };
    if (fxRateUsed !== null) body.fx_rate_used = fxRateUsed;
    if (multiplierUsed !== null) body.multiplier_used = multiplierUsed;
    const response = await api.put(`/artworks/${id}/price`, body);
    return response.data;
  }
};

// Categories
export const categoriesAPI = {
  getAll: async () => {
    const response = await api.get('/categories');
    return response.data;
  },

  getPublic: async () => {
    const response = await api.get('/categories?publicOnly=true');
    return response.data;
  },

  getById: async (id) => {
    const response = await api.get(`/categories/${id}`);
    return response.data;
  },

  create: async (data) => {
    const response = await api.post('/categories', data);
    return response.data;
  },

  update: async (id, data) => {
    const response = await api.put(`/categories/${id}`, data);
    return response.data;
  },

  delete: async (id) => {
    const response = await api.delete(`/categories/${id}`);
    return response.data;
  }
};

// About Page
export const aboutAPI = {
  get: async () => {
    const response = await api.get('/about');
    return response.data;
  },
  
  update: async (data) => {
    const response = await api.put('/about', data);
    return response.data;
  },
  
  uploadImage: async (imageFile) => {
    const formData = new FormData();
    formData.append('image', imageFile);
    const response = await api.post('/about/upload-image', formData, {
      headers: { 'Content-Type': 'multipart/form-data' }
    });
    return response.data;
  }
};

// Inventory Sync
export const inventorySyncAPI = {
  // workbookFile: File (.xlsx/.xls)
  // imageFiles: { zip: File|null, images: File[] } — both optional
  preview: async (workbookFile, imageFiles = {}) => {
    const formData = new FormData();
    formData.append('file', workbookFile);
    if (imageFiles.zip)    formData.append('imageZip', imageFiles.zip);
    (imageFiles.images || []).forEach(f => formData.append('images', f));
    const response = await api.post('/admin/inventory-sync/preview', formData, {
      headers: { 'Content-Type': 'multipart/form-data' },
    });
    return response.data;
  },

  apply: async (workbookFile, imageFiles = {}) => {
    const formData = new FormData();
    formData.append('file', workbookFile);
    if (imageFiles.zip)    formData.append('imageZip', imageFiles.zip);
    (imageFiles.images || []).forEach(f => formData.append('images', f));
    const response = await api.post('/admin/inventory-sync/apply', formData, {
      headers: { 'Content-Type': 'multipart/form-data' },
    });
    return response.data;
  },

  getAdminArtworks: async () => {
    const response = await api.get('/admin/artworks');
    return response.data;
  },
};

// Order Requests (ORD-01 admin viewing + ORD-02 public submission)
export const orderRequestsAPI = {
  // Public: submit a new order request. { name, email, phone?, message?, items: [{ artwork_id, artwork_size_id?, quantity? }] }
  create: (payload, options) => submitRequest(payload, options),

  getAll: async (status = null) => {
    const response = await api.get('/admin/order-requests', {
      params: status ? { status } : {},
    });
    return response.data;
  },

  getById: async (id) => {
    const response = await api.get(`/admin/order-requests/${id}`);
    return response.data;
  },

  updateStatus: async (id, status) => {
    const response = await api.patch(`/admin/order-requests/${id}/status`, { status });
    return response.data;
  },

  reserve: async (orderId, itemId, physicalInventoryId) => {
    const response = await api.post(`/admin/order-requests/${orderId}/reserve`, {
      item_id: itemId,
      physical_inventory_id: physicalInventoryId,
    });
    return response.data;
  },

  release: async (orderId, itemId) => {
    const response = await api.post(`/admin/order-requests/${orderId}/release`, {
      item_id: itemId,
    });
    return response.data;
  },

  getReservationCandidates: async (orderId, itemId) => {
    const response = await api.get(`/admin/order-requests/${orderId}/items/${itemId}/reservation-candidates`);
    return response.data;
  },
};

// ARCH-INV-04/05: Admin Inventory Views + Mutations
export const inventoryAPI = {
  getShipments: async () => {
    const response = await api.get('/admin/shipments');
    return response.data;
  },

  getShipmentById: async (id) => {
    const response = await api.get(`/admin/shipments/${id}`);
    return response.data;
  },

  getPhysicalInventory: async () => {
    const response = await api.get('/admin/physical-inventory');
    return response.data;
  },

  // ARCH-INV-10 CP1: lightweight artwork list (id, title, sku, status, sizes) for selectors.
  // ARCHIVED/SOLD are excluded unless includeAll is true.
  getArtworkOptions: async (includeAll = false) => {
    const response = await api.get('/admin/artwork-options', {
      params: includeAll ? { include_all: 'true' } : {},
    });
    return response.data;
  },

  // Accepts the original numeric physical-inventory id, or (ARCH-INV-10 CP2) a filter object:
  // { physical_inventory_id, artwork_id, movement_type, date_from, date_to, limit, offset }.
  // Blank filter values are omitted.
  getInventoryMovements: async (filtersOrPiId = null) => {
    let params = {};
    if (filtersOrPiId && typeof filtersOrPiId === 'object') {
      params = Object.fromEntries(
        Object.entries(filtersOrPiId).filter(([, v]) => v !== '' && v !== null && v !== undefined)
      );
    } else if (filtersOrPiId) {
      params = { physical_inventory_id: filtersOrPiId };
    }
    const response = await api.get('/admin/inventory-movements', { params });
    return response.data;
  },

  // ARCH-INV-10 CP2: read-only availability warnings (DEPLETED / UNTRACKED) for public IN_STOCK artworks.
  getInventoryAlerts: async () => {
    const response = await api.get('/admin/inventory-alerts');
    return response.data;
  },

  // ARCH-INV-05 mutations
  createShipment: async (data) => {
    const response = await api.post('/admin/shipments', data);
    return response.data;
  },

  updateShipment: async (id, fields) => {
    const response = await api.patch(`/admin/shipments/${id}`, fields);
    return response.data;
  },

  addShipmentItem: async (shipmentId, data) => {
    const response = await api.post(`/admin/shipments/${shipmentId}/items`, data);
    return response.data;
  },

  removeShipmentItem: async (shipmentId, itemId) => {
    const response = await api.delete(`/admin/shipments/${shipmentId}/items/${itemId}`);
    return response.data;
  },

  getPhysicalInventorySummaryForArtwork: async (artworkId) => {
    const response = await api.get('/admin/physical-inventory/summary', {
      params: { artwork_id: artworkId },
    });
    return response.data;
  },

  // ARCH-INV-06
  getPhysicalInventoryByShipment: async (shipmentId) => {
    const response = await api.get('/admin/physical-inventory', {
      params: { shipment_id: shipmentId },
    });
    return response.data;
  },

  updatePhysicalInventoryStatus: async (piId, status, conditionNotes = null) => {
    const body = { status };
    if (conditionNotes) body.condition_notes = conditionNotes;
    const response = await api.patch(`/admin/physical-inventory/${piId}/status`, body);
    return response.data;
  },
};

// ARCH-INV-11: shipment-linked supplier invoices, expenses and landed cost (admin only).
const data = (request) => request.then((response) => response.data);
const multipart = { headers: { 'Content-Type': 'multipart/form-data' } };

export const invoicingAPI = {
  getCosting: (shipmentId) => data(api.get(`/admin/shipments/${shipmentId}/costing`)),
  saveCostingSettings: (shipmentId, body) => data(api.put(`/admin/shipments/${shipmentId}/costing/settings`, body)),
  saveLine: (shipmentId, itemId, body) => data(api.put(`/admin/shipments/${shipmentId}/costing/lines/${itemId}`, body)),

  addExpense: (shipmentId, body) => data(api.post(`/admin/shipments/${shipmentId}/expenses`, body)),
  updateExpense: (expenseId, body) => data(api.put(`/admin/expenses/${expenseId}`, body)),
  voidExpense: (expenseId, body) => data(api.post(`/admin/expenses/${expenseId}/void`, body)),
  recordRecovery: (expenseId, body) => data(api.post(`/admin/expenses/${expenseId}/recoveries`, body)),
  reverseRecovery: (recoveryId, body) => data(api.post(`/admin/recoveries/${recoveryId}/reverse`, body)),
  previewAllocation: (expenseId, body) => data(api.post(`/admin/expenses/${expenseId}/allocation/preview`, body)),
  saveAllocation: (expenseId, body) => data(api.post(`/admin/expenses/${expenseId}/allocation`, body)),
  getAllocationHistory: (expenseId) => data(api.get(`/admin/expenses/${expenseId}/allocation/history`)),
  addReceipt: (expenseId, file) => {
    const form = new FormData();
    form.append('file', file);
    return data(api.post(`/admin/expenses/${expenseId}/documents`, form, multipart));
  },

  listInvoices: (shipmentId) => data(api.get(`/admin/shipments/${shipmentId}/invoices`)),
  createDraft: (shipmentId, body) => data(api.post(`/admin/shipments/${shipmentId}/invoices`, body)),
  attachExternal: (shipmentId, form) => data(api.post(`/admin/shipments/${shipmentId}/invoices/external`, form, multipart)),
  getInvoice: (invoiceId) => data(api.get(`/admin/invoices/${invoiceId}`)),
  saveDraft: (invoiceId, body) => data(api.put(`/admin/invoices/${invoiceId}`, body)),
  issue: (invoiceId, body) => data(api.post(`/admin/invoices/${invoiceId}/issue`, body)),
  revise: (invoiceId, body) => data(api.post(`/admin/invoices/${invoiceId}/revise`, body)),
  voidInvoice: (invoiceId, body) => data(api.post(`/admin/invoices/${invoiceId}/void`, body)),
  getAudit: (shipmentId) => data(api.get(`/admin/shipments/${shipmentId}/invoice-audit`)),

  // Files are fetched with the admin token and handed to the browser as blobs; there are no public file links.
  getInvoicePdf: (invoiceId) => data(api.get(`/admin/invoices/${invoiceId}/preview.pdf`, { responseType: 'blob' })),
  getDocument: (documentId) => data(api.get(`/admin/documents/${documentId}/download`, { responseType: 'blob' })),

  getBusinessDetails: () => data(api.get('/admin/invoice-settings')),
  saveBusinessDetails: (body) => data(api.put('/admin/invoice-settings', body)),
};

export default api;

// ARCH-POS-01 (POS-5): sales tax locations and rates (owner only).
export const taxAPI = {
  list: async () => (await api.get('/admin/tax/locations')).data,
  reconciliation: async () => (await api.get('/admin/tax/reconciliation')).data,
  createLocation: async (body) => (await api.post('/admin/tax/locations', body)).data,
  updateLocation: async (id, body) => (await api.put(`/admin/tax/locations/${id}`, body)).data,
  addRate: async (locationId, body) => (await api.post(`/admin/tax/locations/${locationId}/rates`, body)).data,
  updateRate: async (id, body) => (await api.put(`/admin/tax/rates/${id}`, body)).data,
};

// ARCH-POS-01 (POS-6): sales screens. Staff and the owner; the /admin routes are the owner's.
const got = async (request) => (await request).data;
// ARCH-POS-01 (POS-10): costs, expenses and profitability (owner only).
export const financeAPI = {
  report: (params) => got(api.get('/admin/finance/report', { params })),
  choices: () => got(api.get('/admin/finance/report/choices')),
  expenses: (params) => got(api.get('/admin/finance/expenses', { params })),
  addExpense: (body) => got(api.post('/admin/finance/expenses', body)),
  reverseExpense: (id, body) => got(api.post(`/admin/finance/expenses/${id}/reverse`, body)),
  correctExpense: (id, body) => got(api.post(`/admin/finance/expenses/${id}/correct`, body)),
  shipments: () => got(api.get('/admin/finance/costs/shipments')),
  shipment: (id) => got(api.get(`/admin/finance/costs/shipments/${id}`)),
  previewShipment: (id, body) => got(api.post(`/admin/finance/costs/shipments/${id}/preview`, body)),
  confirmShipment: (id, body) => got(api.post(`/admin/finance/costs/shipments/${id}/confirm`, body)),
  lineCosts: () => got(api.get('/admin/finance/costs/lines')),
  returnedWork: () => got(api.get('/admin/finance/costs/returned-work')),
  missing: () => got(api.get('/admin/finance/costs/missing')),
  piece: (id) => got(api.get(`/admin/finance/costs/units/${id}`)),
  setPieceCost: (id, body) => got(api.post(`/admin/finance/costs/units/${id}`, body)),
  setLineCost: (id, body) => got(api.post(`/admin/finance/costs/lines/${id}`, body)),
  stock: () => got(api.get('/admin/finance/stock')),
  writeOff: (body) => got(api.post('/admin/finance/write-offs', body)),
  reverseWriteOff: (id, body) => got(api.post(`/admin/finance/write-offs/${id}/reverse`, body)),
  // POS-11: bank and card statements. A statement file is sent as text to this server and nowhere else.
  bankColumns: (body) => got(api.post('/admin/finance/bank/imports/columns', body)),
  bankPreview: (body) => got(api.post('/admin/finance/bank/imports/preview', body)),
  bankImport: (body) => got(api.post('/admin/finance/bank/imports', body)),
  bankImports: () => got(api.get('/admin/finance/bank/imports')),
  excludeImport: (id, body) => got(api.post(`/admin/finance/bank/imports/${id}/exclude`, body)),
  excludeLine: (id, body) => got(api.post(`/admin/finance/bank/lines/${id}/exclude`, body)),
  restoreLine: (id, body = {}) => got(api.post(`/admin/finance/bank/lines/${id}/restore`, body)),
  bankWorkspace: (params) => got(api.get('/admin/finance/bank/workspace', { params })),
  bankLines: (params) => got(api.get('/admin/finance/bank/lines', { params })),
  bankSummary: (params) => got(api.get('/admin/finance/bank/summary', { params })),
  bankMatches: (params) => got(api.get('/admin/finance/bank/matches', { params })),
  previewMatch: (body) => got(api.post('/admin/finance/bank/matches/preview', body)),
  createMatch: (body) => got(api.post('/admin/finance/bank/matches', body)),
  reverseMatch: (id, body) => got(api.post(`/admin/finance/bank/matches/${id}/reverse`, body)),
  // POS-12: sales and use tax, filings the owner made, the books of a period and the accountant's files.
  taxPeriods: (params) => got(api.get('/admin/finance/tax/periods', { params })),
  taxReport: (params) => got(api.get('/admin/finance/tax/report', { params })),
  recordFiling: (body) => got(api.post('/admin/finance/tax/filings', body)),
  withdrawFiling: (id, body) => got(api.post(`/admin/finance/tax/filings/${id}/withdraw`, body)),
  recordTaxPayment: (body) => got(api.post('/admin/finance/tax/payments', body)),
  reverseTaxPayment: (id, body) => got(api.post(`/admin/finance/tax/payments/${id}/reverse`, body)),
  confirmTaxBankLine: (body) => got(api.post('/admin/finance/tax/bank-confirmations', body)),
  removeTaxBankConfirmation: (id, body) => got(api.post(`/admin/finance/tax/bank-confirmations/${id}/remove`, body)),
  useTax: (params) => got(api.get('/admin/finance/tax/use', { params })),
  addUseTax: (body) => got(api.post('/admin/finance/tax/use', body)),
  reverseUseTax: (id, body) => got(api.post(`/admin/finance/tax/use/${id}/reverse`, body)),
  taxAdjustments: (params) => got(api.get('/admin/finance/tax/adjustments', { params })),
  addTaxAdjustment: (body) => got(api.post('/admin/finance/tax/adjustments', body)),
  reverseTaxAdjustment: (id, body) => got(api.post(`/admin/finance/tax/adjustments/${id}/reverse`, body)),
  books: (params) => got(api.get('/admin/finance/books', { params })),
  exportFile: (name, params) => api.get(`/admin/finance/export/${name}`, { params, responseType: 'blob' }),
  filingFile: (id, sheet) => api.get(`/admin/finance/tax/filings/${id}/export`, { params: { sheet }, responseType: 'blob' }),
};

export const salesAPI = {
  catalogue: (q) => got(api.get('/sales/catalogue', { params: q ? { q } : {} })),
  requests: () => got(api.get('/sales/requests')),
  request: (id) => got(api.get(`/sales/requests/${id}`)),
  convertRequest: (id, body) => got(api.post(`/sales/requests/${id}`, body)),
  closeRequest: (id, body) => got(api.post(`/sales/requests/${id}/close`, body)),
  activation: () => got(api.get('/sales/activation')),
  recording: () => got(api.get('/sales/recording')),
  activate: (body) => got(api.post('/sales/activation', body)),
  locations: () => got(api.get('/tax-locations')),
  list: (params) => got(api.get('/sales', { params })),
  unfinished: () => got(api.get('/sales/unfinished')),
  get: (id) => got(api.get(`/sales/${id}`)),
  create: (body) => got(api.post('/sales', body)),
  update: (id, body) => got(api.put(`/sales/${id}`, body)),
  hold: (id, body) => got(api.post(`/sales/${id}/hold`, body || {})),
  complete: (id, body) => got(api.post(`/sales/${id}/complete`, body || {})),
  cancel: (id, reason, extra = {}) => got(api.post(`/sales/${id}/cancel`, { reason, ...extra })),
  pay: (id, body) => got(api.post(`/sales/${id}/payments`, body)),
  paymentOutcome: (id, requestId) => got(api.get(`/sales/${id}/payments/outcome`, { params: { client_request_id: requestId } })),
  verify: (paymentId) => got(api.post(`/payments/${paymentId}/verify`, {})),
  // A refund voided because no money moved also sends the evidence and the owner's confirmation.
  voidPayment: (paymentId, reason, extra = {}) => got(api.post(`/payments/${paymentId}/void`, { reason, ...extra })),
  refund: (paymentId, body) => got(api.post(`/payments/${paymentId}/refund`, body)),
  setFees: (paymentId, body) => got(api.put(`/admin/payments/${paymentId}/fees`, body)),
  reprice: (id, body) => got(api.post(`/sales/${id}/reprice`, body)),
  history: (id) => got(api.get(`/admin/sales/${id}/history`)),
  duplicates: () => got(api.get('/admin/payments/duplicates')),
  approveDuplicate: (id, body) => got(api.post(`/admin/payments/duplicates/${id}/approve`, body)),
  rejectDuplicate: (id, body) => got(api.post(`/admin/payments/duplicates/${id}/reject`, body)),
  receipts: (saleId) => got(api.get(`/sales/${saleId}/receipts`)),
  issueReceipt: (saleId) => got(api.post(`/sales/${saleId}/receipts`, {})),
  receipt: (id) => got(api.get(`/receipts/${id}`)),
  // A receipt that is no longer current is served only to the owner, for the record (audit), never as a customer copy.
  receiptPdf: (id, audit = false) => got(api.get(`/receipts/${id}/pdf`, { responseType: 'blob', ...(audit ? { params: { audit: 1 } } : {}) })),
  emailReceipt: (id, body) => got(api.post(`/receipts/${id}/email`, body)),
  confirmWording: (id, body) => got(api.post(`/receipts/${id}/wording`, body)),
  // POS-9: returns, refunds, kept deposits and corrected receipts. Owner only.
  previewReturn: (saleId, body) => got(api.post(`/sales/${saleId}/returns/preview`, body)),
  recordReturn: (saleId, body) => got(api.post(`/sales/${saleId}/returns`, body)),
  returnOutcome: (saleId, requestId) => got(api.get(`/sales/${saleId}/returns/outcome`, { params: { client_request_id: requestId } })),
  forfeit: (saleId, body) => got(api.post(`/sales/${saleId}/forfeit`, body)),
  reverseReturn: (id, body) => got(api.post(`/returns/${id}/reverse`, body)),
  reverseForfeiture: (id, body) => got(api.post(`/forfeitures/${id}/reverse`, body)),
  setDepositTerms: (saleId, body) => got(api.post(`/sales/${saleId}/deposit-terms`, body)),
  reviewForfeitureTax: (id, body) => got(api.post(`/admin/forfeitures/${id}/tax-review`, body)),
  reviewReversalTax: (reversalId, body) => got(api.post(`/admin/forfeiture-reversals/${reversalId}/tax-review`, body)),
  refundReceipt: (paymentId) => got(api.post(`/payments/${paymentId}/refund-receipt`, {})),
  correctReceipt: (id, body) => got(api.post(`/receipts/${id}/correct`, body)),
  refundReport: (params) => got(api.get('/admin/refunds/report', { params })),
  returnedPieces: () => got(api.get('/admin/returns/pieces')),
  feeRates: () => got(api.get('/admin/payments/fee-rates')),
  addFeeRate: (body) => got(api.post('/admin/payments/fee-rates', body)),
};

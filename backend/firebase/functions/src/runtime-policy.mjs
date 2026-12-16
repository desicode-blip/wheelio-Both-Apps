// Optional: keep only three short interactive reads/saves warm. Payment, photo,
// scheduled and background controllers retain the global scale-to-zero policy.
// Local emulators never reserve instances. CPU, memory and maxInstances remain
// capped by the existing global configuration unless a photo check needs more.
const warmMethods = new Set(['availability', 'savePlace', 'captainPreferences']);
// Owner is asking Aman about the recurring idle cost. Do not enable it merely
// because the code was pulled or redeployed; wait for that explicit decision.
export const interactiveWarmMinimum = 0;
// 15 Dec 2026 (Aman: the admin portal "slows down here and there"): the admin portal and the
// payroll Captain's sign-in/wash steps start on a full CPU instead of a sixth of one, so a
// cold start takes about a second instead of several. No instance is kept warm (no idle cost);
// at most 2 run at once per function, which keeps the regional CPU quota small.
export const fastMethods = new Set(['getAdminHome', 'listAdminCustomers', 'getAdminCustomer', 'listCaptainDirectory', 'getCaptainApplication', 'listCaptainApplications',
  'getPayrollOverview', 'getPayrollDay', 'getCaptainMonth', 'assignPayrollJob', 'smartPlanPayrollDay', 'listPayrollCustomers', 'savePayrollCustomer', 'listPayrollBills', 'recordPayrollPayment',
  'listPayrollAlerts', 'setPayrollLeave', 'createAdminCaptain', 'createAdminCustomer', 'setCaptainAccess', 'setCaptainEmployment', 'getAreaPricing', 'register', 'progress', 'payrollCantDo', 'payrollPhotoLink']);
export function callableRuntime(method, emulator = process.env.FUNCTIONS_EMULATOR === 'true', minimum = interactiveWarmMinimum) {
  if (minimum !== 0 && minimum !== 1) throw new Error('Interactive warming must be zero or one.');
  return {
    minInstances: !emulator && warmMethods.has(method) ? minimum : 0,
    ...(fastMethods.has(method) ? {cpu: 1, ...(['register', 'progress'].includes(method) ? {} : {maxInstances: 2})} : {}),
    ...(['deleteAccount','reviewDeletionRequest'].includes(method) ? {timeoutSeconds: 120} : {}),
    ...(['checkWashPhotos', 'verifyIdentity', 'identifyVehicle'].includes(method)
      ? {timeoutSeconds: 120, memory: '512MiB'} : {}),
  };
}

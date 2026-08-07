const DEMO_ACCOUNTS = [
  { username: 'admin', displayName: '\u8d85\u7ea7\u7ba1\u7406\u5458', role: 'superadmin', password: 'Admin@2026' },
  { username: 'siteadmin', displayName: '\u7ad9\u70b9\u7ba1\u7406\u5458', role: 'site_admin', password: 'SiteAdmin@2026' },
  { username: 'editor', displayName: '\u5185\u5bb9\u7f16\u8f91', role: 'editor', password: 'Editor@2026' },
];

const ROLE_LABELS = {
  superadmin: '\u8d85\u7ba1',
  site_admin: '\u7ad9\u70b9\u7ba1\u7406\u5458',
  editor: '\u5185\u5bb9\u7f16\u8f91',
};

const ROLE_OPTIONS = [
  { value: 'superadmin', label: '\u8d85\u7ba1' },
  { value: 'site_admin', label: '\u7ad9\u70b9\u7ba1\u7406\u5458' },
  { value: 'editor', label: '\u5185\u5bb9\u7f16\u8f91' },
];

function normalizeRole(value) {
  const role = String(value || 'editor');
  return ROLE_LABELS[role] ? role : 'editor';
}

function roleLabel(value) {
  return ROLE_LABELS[normalizeRole(value)] || '\u5185\u5bb9\u7f16\u8f91';
}

function publicAccountList() {
  return DEMO_ACCOUNTS.map((account) => ({
    ...account,
    roleLabel: roleLabel(account.role),
  }));
}

module.exports = {
  DEMO_ACCOUNTS,
  ROLE_LABELS,
  ROLE_OPTIONS,
  normalizeRole,
  roleLabel,
  publicAccountList,
};

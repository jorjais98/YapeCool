export type Role = 'owner' | 'admin' | 'manager' | 'supervisor' | 'cashier' | 'reviewer' | 'viewer';

export type Permission =
  | 'customers:read' | 'customers:write' | 'products:read' | 'products:write'
  | 'inventory:read' | 'inventory:write' | 'sales:read' | 'sales:create' | 'sales:cancel'
  | 'payments:read' | 'payments:manual' | 'payments:review' | 'cash:use' | 'cash:review'
  | 'branches:manage' | 'team:read' | 'team:manage' | 'integrations:manage' | 'settings:manage'
  | 'reports:read' | 'audit:read';

const ALL: Permission[] = [
  'customers:read', 'customers:write', 'products:read', 'products:write', 'inventory:read', 'inventory:write',
  'sales:read', 'sales:create', 'sales:cancel', 'payments:read', 'payments:manual', 'payments:review',
  'cash:use', 'cash:review', 'branches:manage', 'team:read', 'team:manage', 'integrations:manage',
  'settings:manage', 'reports:read', 'audit:read',
];

const without = (...p: Permission[]) => ALL.filter((x) => !p.includes(x));

export const ROLE_PERMISSIONS: Record<Role, Permission[]> = {
  owner: ALL,
  admin: without('settings:manage'),
  manager: without('team:manage', 'integrations:manage', 'settings:manage'),
  supervisor: [
    'customers:read', 'customers:write', 'products:read', 'products:write', 'inventory:read', 'inventory:write',
    'sales:read', 'sales:create', 'sales:cancel', 'payments:read', 'payments:manual', 'payments:review',
    'cash:use', 'cash:review', 'team:read', 'reports:read',
  ],
  cashier: ['customers:read', 'customers:write', 'products:read', 'inventory:read', 'sales:read', 'sales:create', 'payments:read', 'payments:manual', 'cash:use'],
  reviewer: ['customers:read', 'products:read', 'sales:read', 'payments:read', 'payments:manual', 'payments:review', 'reports:read'],
  viewer: ['customers:read', 'products:read', 'inventory:read', 'sales:read', 'payments:read', 'reports:read'],
};

export const ROLES = Object.keys(ROLE_PERMISSIONS) as Role[];
export const INVITABLE_ROLES = ROLES.filter((r) => r !== 'owner') as Exclude<Role, 'owner'>[];

export function can(role: Role, permission: Permission): boolean {
  return ROLE_PERMISSIONS[role]?.includes(permission) ?? false;
}

# Arquitectura de YapeCool

## Producto
Plataforma SaaS multiempresa para pagos, ventas, inventario, clientes, portal de clientes y administración de caja.

## Aplicaciones
- Panel web React/Next.js: administración de empresa, sucursales, equipo, clientes, catálogo, inventario, ventas, caja, conciliación, reportes e integraciones.
- Aplicación móvil Android/iOS: operación móvil, alertas y consultas. Android puede recibir notificaciones autorizadas mediante `NotificationListenerService`; iOS no puede leer notificaciones de otras apps.
- Portal de clientes: experiencia web adaptable y autenticación separada para consultar sus propias compras, pagos y comprobantes.

## Backend
NestJS modular: Auth, Tenants, Businesses, Branches, Staff, Customers, CustomerPortal, Catalog, Inventory, Sales, Cash, Payments, Reconciliation, Integrations, Notifications, Reports y Audit.

## Datos e infraestructura
- PostgreSQL como fuente transaccional.
- Redis + BullMQ para eventos, reintentos y trabajos asíncronos.
- WebSockets/SSE para actualización de estados.
- Almacenamiento privado de documentos/comprobantes con URLs firmadas de corta duración.
- REST API versionada y webhooks firmados para sistemas POS externos.

## Multiempresa y seguridad
Cada registro comercial pertenece a `business_id`; los registros por sucursal también incluyen `branch_id`. Aislamiento con RBAC, RLS de PostgreSQL y validación server-side de tenant. El navegador nunca determina el tenant confiable. Cuentas de empleados y clientes son separadas.

## Conciliación de pagos
Estados: `detected` → `matching` → `confirmed` | `needs_review` | `rejected`.
`confirmed` requiere evidencia autenticada y suficiente, importe/moneda exactos, cuenta receptora esperada, referencia/idempotencia y asociación inequívoca a una venta. Una notificación Android es señal auxiliar, no confirmación bancaria definitiva.

## Inventario y ventas
El stock se registra por sucursal mediante movimientos inmutables. La venta, líneas, descuento de stock, movimiento de inventario y creación de orden de pago deben ejecutarse en una transacción DB idempotente. Las devoluciones y correcciones generan movimientos compensatorios, nunca borrado del historial.

## Fuentes de evidencia
- `gateway_webhook`: validar firma, timestamp, cuenta/merchant, estado final e idempotencia.
- `bank_feed`: conexión autorizada con banco/proveedor.
- `device_notification`: evidencia auxiliar sujeta a revisión.
- `manual`: decisión humana con motivo y auditoría.

## Privacidad
El portal de clientes solo expone sus propios registros dentro del negocio. Aplicar minimización de datos, consentimiento, retención limitada y controles de acceso.

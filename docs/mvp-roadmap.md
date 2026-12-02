# Roadmap del MVP

## MVP 0 — prototipo y contratos (entregado parcialmente)
- Identidad visual aprobada e integrada.
- Dashboard demostrativo con movimientos y filtros.
- Esquema de datos inicial y arquitectura documentada.

## MVP 1 — núcleo backend
- Login, organizaciones, negocios, sucursales y roles.
- Ventas y órdenes de cobro pendientes.
- Registro de eventos de pago idempotentes.
- Motor de conciliación determinista.
- Bandeja de revisión manual y auditoría.

## MVP 2 — fuentes reales
- Webhooks de una pasarela autorizada en sandbox y producción.
- App Android con registro de dispositivo y NotificationListenerService opcional.
- Revisión manual para notificaciones ambiguas.
- No afirmar integración directa de Yape/Plin ni bancos sin contrato/documentación y pruebas de acceso.

## MVP 3 — iOS y producto comercial
- App iOS para administración, notificaciones propias y revisión.
- Webhooks para POS externos, API keys y documentación.
- Suscripciones, límites por plan y panel multiempresa.

## Criterios de aceptación de conciliación
- Un mismo evento repetido no duplica un pago.
- Un importe coincidente sin referencia inequívoca no se auto-confirma.
- Un evento con firma inválida se rechaza.
- Un usuario de un negocio no puede leer datos de otro.
- Toda confirmación/rechazo manual registra usuario, hora y motivo.

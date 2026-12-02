# YapeCool — módulos comerciales

## Alcance agregado al MVP

- Clientes por negocio, con documento, contacto, estado e historial.
- Portal privado de clientes con identidad separada de los usuarios internos.
- Catálogo de productos, categorías, SKU/código de barras, precios y umbral de stock mínimo.
- Inventario por sucursal mediante libro inmutable de movimientos y saldo de consulta.
- Ventas con detalle de productos, snapshots de precio/costo, cliente opcional y cajero responsable.
- Caja por cajero y sucursal, con apertura, cierre, diferencia y movimientos.
- Roles internos: owner, admin, manager, supervisor, cashier, reviewer y viewer.

## Reglas de negocio obligatorias

1. Toda consulta y mutación de datos comerciales debe estar limitada al negocio autenticado; nunca confiar en `business_id` enviado por el navegador.
2. El portal de clientes usa credenciales separadas de las cuentas del personal. Un cliente solo puede consultar su propio perfil, ventas, pagos y comprobantes de ese negocio.
3. El inventario se modifica en transacciones atómicas: insertar `inventory_movements` y actualizar `inventory_balances` juntos. No borrar movimientos históricos; corregir con un movimiento compensatorio.
4. Una venta con stock controlado no puede finalizar si la sucursal no tiene saldo suficiente, salvo que el negocio habilite explícitamente ventas bajo pedido.
5. Registrar la venta, sus líneas, el movimiento de stock y la orden de pago debe ser transaccional e idempotente.
6. La venta no se marca pagada solo porque el cliente adjunte una captura o por una notificación de texto no autenticada.
7. Los cambios de precio, ajustes de stock, anulaciones, devoluciones, cierres de caja y revisiones de pago generan auditoría.
8. No almacenar PAN, PIN, OTP, contraseñas bancarias ni credenciales de billeteras. Contraseñas del portal con Argon2id o bcrypt y MFA para personal privilegiado.

## Portal de clientes

- Invitación por correo o teléfono con verificación de contacto.
- Inicio de sesión y recuperación segura.
- Historial y detalle de compras.
- Estado de pagos y comprobantes disponibles.
- Solicitudes de actualización de datos.
- No muestra notas internas, datos de otros clientes ni reportes del negocio.

## Límites de esta entrega

El panel web es un prototipo interactivo de frontend con datos de demostración. Permite probar navegación y agregar clientes/productos localmente durante la sesión. No incluye todavía backend conectado, autenticación real, persistencia, POS operativo, emisión tributaria, integración bancaria ni despliegue. La migración SQL define la base para desarrollar esos servicios.

# Aplicaciones móviles YapeCool

Se recomienda React Native bare workflow para compartir la interfaz Android/iOS y mantener módulos nativos donde la plataforma lo requiera.

## Android
- Registro/vinculación segura del dispositivo.
- Módulo nativo opcional basado en `NotificationListenerService`, activado solo con consentimiento explícito.
- Lista permitida de apps de origen y minimización del contenido enviado.
- Notificaciones detectadas se tratan como evidencia auxiliar y pueden requerir revisión; no confirman por sí solas un pago bancario.

## iOS
- Inicio de sesión, ventas, clientes, inventario, pagos, reportes y alertas propias.
- Recibe eventos de pasarelas/backend.
- No ofrece lectura general de notificaciones de Yape, Plin ni otras apps.

## Seguridad
No pedir ni almacenar PIN, OTP o contraseñas de billeteras/bancos. Cifrar tokens, permitir revocar dispositivos y registrar auditoría de vinculación.

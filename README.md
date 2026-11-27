# Cine2Gether reparado

## Requisitos
- Node.js 18 o superior
- npm

## Instalación
1. Descomprime el proyecto.
2. Abre una terminal dentro de la carpeta del proyecto.
3. Ejecuta `npm install`.
4. Copia `.env.example` como `.env`.
5. Cambia `VIP_KEY` por una clave privada que no compartas públicamente.
6. Ejecuta `npm start`.
7. Abre `http://localhost:3000`.

## Cómo usar las salas
- Escribe un nombre y un código de sala.
- Comparte el mismo código con tus amigos.
- La primera persona que entra será anfitriona.
- El anfitrión y los usuarios VIP pueden controlar la reproducción, pasar videos, ordenar/vaciar la cola y expulsar participantes.
- Cualquier participante puede buscar videos, agregarlos a la cola y chatear.

## Importante
- Los códigos de sala distinguen mayúsculas/minúsculas en el servidor, pero la interfaz los convierte a minúsculas.
- Las salas y su contenido se guardan en memoria: se reinician al reiniciar el servidor.
- La lista de expulsados también se guarda en memoria y se pierde al reiniciar el servidor. Para una aplicación pública se recomienda una base de datos.
- Algunos videos de YouTube impiden la reproducción incrustada por decisión de sus propietarios.
- Los enlaces directos deben apuntar a archivos de video compatibles con el navegador y permitir su reproducción desde tu sitio.
- Para producción, configura HTTPS, límites de peticiones y almacenamiento persistente.

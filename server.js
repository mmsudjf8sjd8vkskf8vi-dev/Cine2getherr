require('dotenv').config();

const express = require('express');
const http = require('http');
const path = require('path');
const { randomUUID } = require('crypto');
const { Server } = require('socket.io');
const YouTube = require('youtube-sr').default;

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: false },
  pingInterval: 25000,
  pingTimeout: 20000,
  maxHttpBufferSize: 1e6
});

const PORT = Number(process.env.PORT) || 3000;
const VIP_KEY = process.env.VIP_KEY || '';
const MAX_QUEUE = 100;
const MAX_CHAT_MESSAGES = 100;
const ROOM_ID_RE = /^[a-zA-Z0-9_-]{1,32}$/;

app.use(express.static(path.join(__dirname, 'public')));
app.get('/health', (_req, res) => res.json({ ok: true, app: 'Cine2Gether' }));

const rooms = new Map();

function cleanText(value, max = 100) {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function validRoomId(value) {
  const id = cleanText(value || 'general', 32) || 'general';
  return ROOM_ID_RE.test(id) ? id : null;
}

function createRoom(id) {
  return {
    id,
    users: new Map(),
    banned: new Set(), // clientId persistente, no socket.id
    queue: [],
    currentVideo: null,
    isPlaying: false,
    currentTime: 0,
    lastUpdate: Date.now(),
    messages: [],
    hostClientId: null
  };
}

function getRoom(id) {
  if (!rooms.has(id)) rooms.set(id, createRoom(id));
  return rooms.get(id);
}

function getSyncedTime(room) {
  if (!room.isPlaying) return room.currentTime;
  return Math.max(0, room.currentTime + (Date.now() - room.lastUpdate) / 1000);
}

function roomState(room) {
  return {
    roomId: room.id,
    users: [...room.users.values()].map(u => ({
      id: u.socketId,
      name: u.name,
      isVip: u.isVip,
      isHost: u.clientId === room.hostClientId
    })),
    hostClientId: room.hostClientId,
    queue: room.queue,
    currentVideo: room.currentVideo,
    isPlaying: room.isPlaying,
    currentTime: getSyncedTime(room),
    messages: room.messages.slice(-MAX_CHAT_MESSAGES)
  };
}

function broadcastRoom(room) {
  io.to(room.id).emit('room_state', roomState(room));
}

function parseYouTubeVideoId(input) {
  try {
    const u = new URL(input);
    const host = u.hostname.toLowerCase().replace(/^www\./, '');
    if (host === 'youtu.be') return u.pathname.split('/').filter(Boolean)[0] || null;
    if (['youtube.com', 'm.youtube.com', 'music.youtube.com'].includes(host)) {
      if (u.searchParams.has('v')) return u.searchParams.get('v');
      const parts = u.pathname.split('/').filter(Boolean);
      if (['embed', 'shorts', 'live'].includes(parts[0])) return parts[1] || null;
    }
  } catch {}
  return null;
}

function parsePlaylistId(input) {
  try {
    const u = new URL(input);
    const host = u.hostname.toLowerCase().replace(/^www\./, '');
    if (['youtube.com', 'm.youtube.com', 'music.youtube.com'].includes(host)) {
      return u.searchParams.get('list');
    }
  } catch {}
  return null;
}

function normalizeVideo(v) {
  if (!v || typeof v !== 'object') return null;
  const id = cleanText(v.id, 80);
  const url = cleanText(v.url, 2048);
  const type = v.type === 'direct' ? 'direct' : 'youtube';

  if (type === 'youtube') {
    const videoId = id || parseYouTubeVideoId(url);
    if (!videoId || !/^[a-zA-Z0-9_-]{6,20}$/.test(videoId)) return null;
    return {
      id: videoId,
      title: cleanText(v.title, 180) || 'Video de YouTube',
      thumbnail: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
      url: `https://www.youtube.com/watch?v=${videoId}`,
      type: 'youtube'
    };
  }

  try {
    const parsed = new URL(url);
    if (!['http:', 'https:'].includes(parsed.protocol)) return null;
    return {
      id: id || randomUUID(),
      title: cleanText(v.title, 180) || parsed.hostname,
      thumbnail: '',
      url: parsed.href,
      type: 'direct'
    };
  } catch {
    return null;
  }
}

async function searchOrParseInput(input) {
  const value = cleanText(input, 2048);
  if (!value) return { results: [], directItems: [] };

  const playlistId = parsePlaylistId(value);
  if (playlistId) {
    const playlist = await YouTube.getPlaylist(
      `https://www.youtube.com/playlist?list=${encodeURIComponent(playlistId)}`,
      { fetchAll: true }
    );
    const items = (playlist?.videos || []).map(v => normalizeVideo({
      id: v?.id,
      title: v?.title,
      thumbnail: v?.thumbnail?.url,
      type: 'youtube'
    })).filter(Boolean);
    return { results: items, directItems: items };
  }

  const videoId = parseYouTubeVideoId(value);
  if (videoId) {
    const item = normalizeVideo({ id: videoId, type: 'youtube' });
    return { results: item ? [item] : [], directItems: item ? [item] : [] };
  }

  if (/^https?:\/\//i.test(value)) {
    const item = normalizeVideo({ url: value, title: value, type: 'direct' });
    return { results: item ? [item] : [], directItems: item ? [item] : [] };
  }

  const found = await YouTube.search(value, { limit: 8, type: 'video' });
  const items = (found || []).map(v => normalizeVideo({
    id: v?.id,
    title: v?.title,
    type: 'youtube'
  })).filter(Boolean);
  return { results: items, directItems: [] };
}

function canControl(room, user) {
  return Boolean(user && (user.isVip || user.clientId === room.hostClientId));
}

function playNext(room) {
  room.currentVideo = room.queue.shift() || null;
  room.currentTime = 0;
  room.isPlaying = Boolean(room.currentVideo);
  room.lastUpdate = Date.now();
}

function removeUserFromRoom(socket, roomId) {
  const room = rooms.get(roomId);
  if (!room) return;
  const user = room.users.get(socket.id);
  if (user) {
    room.users.delete(socket.id);
    if (room.hostClientId === user.clientId) {
      room.hostClientId = room.users.size
        ? [...room.users.values()][0].clientId
        : null;
    }
    broadcastRoom(room);
  }
  socket.leave(roomId);
}

io.on('connection', socket => {
  socket.data.roomId = null;
  socket.data.clientId = null;

  socket.on('join_room', ({ roomId, userName, clientId } = {}) => {
    const id = validRoomId(roomId);
    const stableClientId = cleanText(clientId, 80);
    const name = cleanText(userName, 24) || `Usuario_${Math.floor(100 + Math.random() * 900)}`;

    if (!id || !/^[a-zA-Z0-9_-]{8,80}$/.test(stableClientId)) {
      socket.emit('error_msg', 'Nombre de sala o identificador inválido.');
      return;
    }

    const room = getRoom(id);
    if (room.banned.has(stableClientId)) {
      socket.emit('banned', { message: 'No puedes volver a entrar a esta sala.' });
      return;
    }

    if (socket.data.roomId) removeUserFromRoom(socket, socket.data.roomId);

    // Evita dos conexiones simultáneas con el mismo identificador en una sala.
    for (const [oldSocketId, oldUser] of room.users.entries()) {
      if (oldUser.clientId === stableClientId && oldSocketId !== socket.id) {
        room.users.delete(oldSocketId);
        const oldSocket = io.sockets.sockets.get(oldSocketId);
        if (oldSocket) {
          oldSocket.leave(id);
          oldSocket.emit('session_replaced');
        }
      }
    }

    const user = {
      socketId: socket.id,
      clientId: stableClientId,
      name,
      isVip: false
    };
    room.users.set(socket.id, user);
    if (!room.hostClientId) room.hostClientId = stableClientId;

    socket.data.roomId = id;
    socket.data.clientId = stableClientId;
    socket.join(id);

    socket.emit('joined_success', {
      user: { name, isVip: false },
      roomId: id,
      clientId: stableClientId
    });
    broadcastRoom(room);
  });

  socket.on('leave_room', () => {
    if (socket.data.roomId) {
      const id = socket.data.roomId;
      removeUserFromRoom(socket, id);
      socket.data.roomId = null;
    }
  });

  socket.on('activate_vip', ({ key } = {}) => {
    const room = rooms.get(socket.data.roomId);
    if (!room || !VIP_KEY) {
      socket.emit('vip_status', { isVip: false, message: 'El acceso VIP no está configurado.' });
      return;
    }
    const user = room.users.get(socket.id);
    if (cleanText(key, 200) === VIP_KEY) {
      user.isVip = true;
      socket.emit('vip_status', { isVip: true, message: 'Modo VIP activado.' });
      broadcastRoom(room);
    } else {
      socket.emit('vip_status', { isVip: false, message: 'Clave VIP incorrecta.' });
    }
  });

  socket.on('search_media', async ({ query } = {}) => {
    try {
      const { results } = await searchOrParseInput(query);
      socket.emit('search_results', { results });
    } catch (err) {
      console.error('Error buscando contenido:', err.message);
      socket.emit('error_msg', 'No se pudieron obtener resultados. Intenta con otro enlace o búsqueda.');
    }
  });

  socket.on('add_media', async ({ input, item, playNow = false } = {}) => {
    const roomId = socket.data.roomId;
    const room = roomId && rooms.get(roomId);
    const user = room?.users.get(socket.id);
    if (!room || !user) return;

    try {
      let items = [];
      if (item) {
        const normalized = normalizeVideo(item);
        if (normalized) items = [normalized];
      } else {
        const parsed = await searchOrParseInput(input);
        items = parsed.directItems.length ? parsed.directItems : parsed.results.slice(0, 1);
      }

      // La búsqueda es asíncrona: confirmar que el usuario sigue en la misma sala.
      if (socket.data.roomId !== roomId || !rooms.get(roomId)?.users.has(socket.id)) return;
      if (!items.length) {
        socket.emit('error_msg', 'No se encontró un video válido para agregar.');
        return;
      }

      const currentRoom = rooms.get(roomId);
      if (currentRoom.queue.length + items.length > MAX_QUEUE) {
        socket.emit('error_msg', `La cola admite como máximo ${MAX_QUEUE} videos.`);
        return;
      }

      if (playNow && !canControl(currentRoom, user)) {
        socket.emit('error_msg', 'Solo el anfitrión o un usuario VIP puede reproducir inmediatamente.');
        return;
      }

      if (playNow) {
        if (currentRoom.currentVideo) currentRoom.queue.unshift(currentRoom.currentVideo);
        currentRoom.currentVideo = items[0];
        currentRoom.queue.push(...items.slice(1));
        currentRoom.currentTime = 0;
        currentRoom.isPlaying = true;
        currentRoom.lastUpdate = Date.now();
      } else {
        currentRoom.queue.push(...items);
        if (!currentRoom.currentVideo) playNext(currentRoom);
      }
      broadcastRoom(currentRoom);
    } catch (err) {
      console.error('Error agregando contenido:', err.message);
      socket.emit('error_msg', 'No se pudo cargar el video o la playlist.');
    }
  });

  socket.on('player_sync', ({ action, time } = {}) => {
    const room = rooms.get(socket.data.roomId);
    const user = room?.users.get(socket.id);
    if (!room || !user || !canControl(room, user)) {
      socket.emit('error_msg', 'Solo el anfitrión o un usuario VIP puede controlar la reproducción.');
      return;
    }
    if (!room.currentVideo) return;

    if (['play', 'pause', 'seek'].includes(action)) {
      const safeTime = Number.isFinite(Number(time)) ? Math.max(0, Math.min(Number(time), 24 * 60 * 60)) : getSyncedTime(room);
      room.currentTime = safeTime;
      room.lastUpdate = Date.now();
      if (action === 'play') room.isPlaying = true;
      if (action === 'pause') room.isPlaying = false;

      socket.to(room.id).emit('player_sync', {
        action,
        time: room.currentTime,
        isPlaying: room.isPlaying,
        timestamp: room.lastUpdate
      });
      socket.emit('sync_ack', { action, time: room.currentTime, isPlaying: room.isPlaying });
    }
  });

  socket.on('next_video', () => {
    const room = rooms.get(socket.data.roomId);
    const user = room?.users.get(socket.id);
    if (!room || !user || !canControl(room, user)) {
      socket.emit('error_msg', 'Solo el anfitrión o un usuario VIP puede pasar al siguiente video.');
      return;
    }
    playNext(room);
    broadcastRoom(room);
  });

  socket.on('remove_queue_item', ({ index } = {}) => {
    const room = rooms.get(socket.data.roomId);
    const user = room?.users.get(socket.id);
    if (!room || !user || !canControl(room, user)) return;
    const i = Number(index);
    if (!Number.isInteger(i) || i < 0 || i >= room.queue.length) return;
    room.queue.splice(i, 1);
    broadcastRoom(room);
  });

  socket.on('move_queue_item', ({ from, to } = {}) => {
    const room = rooms.get(socket.data.roomId);
    const user = room?.users.get(socket.id);
    if (!room || !user || !canControl(room, user)) return;
    const a = Number(from), b = Number(to);
    if (![a, b].every(Number.isInteger) || a < 0 || b < 0 || a >= room.queue.length || b >= room.queue.length) return;
    const [item] = room.queue.splice(a, 1);
    room.queue.splice(b, 0, item);
    broadcastRoom(room);
  });

  socket.on('clear_queue', () => {
    const room = rooms.get(socket.data.roomId);
    const user = room?.users.get(socket.id);
    if (!room || !user || !canControl(room, user)) return;
    room.queue = [];
    broadcastRoom(room);
  });

  socket.on('kick_user', ({ targetId } = {}) => {
    const room = rooms.get(socket.data.roomId);
    const requester = room?.users.get(socket.id);
    if (!room || !requester || !canControl(room, requester)) {
      socket.emit('error_msg', 'Solo el anfitrión o un usuario VIP puede expulsar.');
      return;
    }
    const target = room.users.get(targetId);
    if (!target || targetId === socket.id) return;

    room.banned.add(target.clientId);
    room.users.delete(targetId);
    const targetSocket = io.sockets.sockets.get(targetId);
    if (targetSocket) {
      targetSocket.emit('kicked', { message: 'Has sido expulsado de esta sala.' });
      targetSocket.leave(room.id);
      targetSocket.data.roomId = null;
    }
    if (room.hostClientId === target.clientId) {
      room.hostClientId = room.users.size ? [...room.users.values()][0].clientId : null;
    }
    broadcastRoom(room);
  });

  socket.on('chat_message', ({ text } = {}) => {
    const room = rooms.get(socket.data.roomId);
    const user = room?.users.get(socket.id);
    const messageText = cleanText(text, 300);
    if (!room || !user || !messageText) return;

    const msg = {
      id: randomUUID(),
      sender: user.name,
      isVip: user.isVip,
      text: messageText,
      time: new Date().toISOString()
    };
    room.messages.push(msg);
    if (room.messages.length > MAX_CHAT_MESSAGES) room.messages.shift();
    io.to(room.id).emit('chat_message', msg);
  });

  socket.on('disconnect', () => {
    if (socket.data.roomId) removeUserFromRoom(socket, socket.data.roomId);
  });
});

server.listen(PORT, () => {
  console.log(`Cine2Gether activo en http://localhost:${PORT}`);
  if (!VIP_KEY) console.warn('Aviso: define VIP_KEY en el archivo .env para habilitar VIP.');
});

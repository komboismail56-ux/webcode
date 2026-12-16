export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method === 'OPTIONS') {
      return new Response(null, {
        headers: {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type, Authorization',
        },
      });
    }

    if (path.startsWith('/api/')) {
      try {
        return await handleApi(request, env, path);
      } catch (err) {
        return json({ error: err.message || 'Server error' }, 500);
      }
    }

    return new Response(HTML_APP, {
      headers: { 'Content-Type': 'text/html; charset=utf-8' },
    });
  },
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

async function hashPassword(password) {
  const data = new TextEncoder().encode(password + 'vovqra_salt_v1');
  const hash = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(hash))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

async function getAuthUser(request, env) {
  const auth = request.headers.get('Authorization') || '';
  const token = auth.replace('Bearer ', '').trim();
  if (!token) return null;

  const now = Date.now();
  const row = await env.DB.prepare(
    `SELECT u.id, u.phone, u.username, u.display_name, u.avatar_color, COALESCE(u.avatar_url, '') AS avatar_url
     FROM sessions s
     JOIN users u ON s.user_id = u.id
     WHERE s.token = ? AND s.expires_at > ?`
  )
    .bind(token, now)
    .first();

  return row || null;
}

async function handleApi(request, env, path) {
  const method = request.method;

  if (path === '/api/register' && method === 'POST') {
    const body = await request.json();
    const phone = String(body.phone || '').replace(/\s+/g, '');
    const username = String(body.username || '')
      .toLowerCase()
      .replace(/[^a-z0-9_]/g, '');
    const displayName = String(body.display_name || '').trim();
    const password = String(body.password || '');

    if (!phone || phone.length < 8) {
      return json({ error: 'Enter a valid phone number with country code.' }, 400);
    }
    if (!username || username.length < 3) {
      return json({ error: 'Username must be at least 3 characters (letters, numbers, _).' }, 400);
    }
    if (!displayName) {
      return json({ error: 'Display name is required.' }, 400);
    }
    if (password.length < 4) {
      return json({ error: 'PIN/Password must be at least 4 characters.' }, 400);
    }

    const existing = await env.DB.prepare(
      'SELECT id FROM users WHERE phone = ? OR username = ?'
    )
      .bind(phone, username)
      .first();
    if (existing) {
      return json({ error: 'Phone number or username is already registered.' }, 409);
    }

    const colors = ['#008069', '#0284c7', '#7c3aed', '#db2777', '#d97706', '#059669'];
    const avatarColor = colors[Math.floor(Math.random() * colors.length)];
    const passHash = await hashPassword(password);
    const now = Date.now();

    const res = await env.DB.prepare(
      `INSERT INTO users (phone, username, display_name, password_hash, avatar_color, avatar_url, created_at)
       VALUES (?, ?, ?, ?, ?, '', ?)`
    )
      .bind(phone, username, displayName, passHash, avatarColor, now)
      .run();

    const userId = res.meta.last_row_id;
    const token = crypto.randomUUID();
    await env.DB.prepare(
      'INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, ?)'
    )
      .bind(token, userId, now + 30 * 24 * 60 * 60 * 1000)
      .run();

    return json({
      token,
      user: {
        id: userId,
        phone,
        username,
        display_name: displayName,
        avatar_color: avatarColor,
        avatar_url: '',
      },
    });
  }

  if (path === '/api/login' && method === 'POST') {
    const body = await request.json();
    const phone = String(body.phone || '').replace(/\s+/g, '');
    const password = String(body.password || '');
    const passHash = await hashPassword(password);

    const user = await env.DB.prepare(
      `SELECT id, phone, username, display_name, avatar_color, COALESCE(avatar_url, '') AS avatar_url
       FROM users
       WHERE phone = ? AND password_hash = ?`
    )
      .bind(phone, passHash)
      .first();

    if (!user) {
      return json({ error: 'Invalid phone number or password.' }, 401);
    }

    const token = crypto.randomUUID();
    await env.DB.prepare(
      'INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, ?)'
    )
      .bind(token, user.id, Date.now() + 30 * 24 * 60 * 60 * 1000)
      .run();

    return json({ token, user });
  }

  const me = await getAuthUser(request, env);
  if (!me) {
    return json({ error: 'Unauthorized' }, 401);
  }

  if (path === '/api/me' && method === 'GET') {
    return json({ user: me });
  }

  if (path === '/api/profile/avatar' && method === 'POST') {
    const body = await request.json();
    const avatarUrl = String(body.avatar_url || '');
    if (avatarUrl.length > 950000) {
      return json({ error: 'Profile image too large.' }, 413);
    }
    await env.DB.prepare('UPDATE users SET avatar_url = ? WHERE id = ?')
      .bind(avatarUrl, me.id)
      .run();
    return json({ avatar_url: avatarUrl });
  }

  if (path === '/api/people' && method === 'GET') {
    const q = (new URL(request.url).searchParams.get('q') || '').trim().toLowerCase();
    const sql = q
      ? `SELECT u.id, u.phone, u.username, u.display_name, u.avatar_color, COALESCE(u.avatar_url, '') AS avatar_url,
                fr.id AS req_id, fr.sender_id AS req_sender_id, fr.status AS req_status
         FROM users u
         LEFT JOIN friend_requests fr
           ON (fr.sender_id = ? AND fr.receiver_id = u.id)
           OR (fr.sender_id = u.id AND fr.receiver_id = ?)
         WHERE u.id != ? AND (LOWER(u.username) LIKE ? OR u.phone LIKE ? OR LOWER(u.display_name) LIKE ?)
         ORDER BY u.display_name ASC LIMIT 50`
      : `SELECT u.id, u.phone, u.username, u.display_name, u.avatar_color, COALESCE(u.avatar_url, '') AS avatar_url,
                fr.id AS req_id, fr.sender_id AS req_sender_id, fr.status AS req_status
         FROM users u
         LEFT JOIN friend_requests fr
           ON (fr.sender_id = ? AND fr.receiver_id = u.id)
           OR (fr.sender_id = u.id AND fr.receiver_id = ?)
         WHERE u.id != ?
         ORDER BY u.display_name ASC LIMIT 50`;

    const stmt = q
      ? env.DB.prepare(sql).bind(me.id, me.id, me.id, `%${q}%`, `%${q}%`, `%${q}%`)
      : env.DB.prepare(sql).bind(me.id, me.id, me.id);

    const { results } = await stmt.all();
    return json({ people: results || [] });
  }

  if (path === '/api/friends/request' && method === 'POST') {
    const body = await request.json();
    const targetId = Number(body.user_id);
    if (!targetId || targetId === me.id) return json({ error: 'Invalid user' }, 400);

    const existing = await env.DB.prepare(
      `SELECT id, status FROM friend_requests
       WHERE (sender_id = ? AND receiver_id = ?) OR (sender_id = ? AND receiver_id = ?)`
    )
      .bind(me.id, targetId, targetId, me.id)
      .first();

    if (existing) {
      return json({ status: existing.status });
    }

    await env.DB.prepare(
      `INSERT INTO friend_requests (sender_id, receiver_id, status, created_at)
       VALUES (?, ?, 'pending', ?)`
    )
      .bind(me.id, targetId, Date.now())
      .run();

    return json({ status: 'pending' });
  }

  if (path === '/api/friends/accept' && method === 'POST') {
    const body = await request.json();
    const requesterId = Number(body.user_id);
    if (!requesterId) return json({ error: 'Invalid requester' }, 400);

    await env.DB.prepare(
      `UPDATE friend_requests SET status = 'accepted'
       WHERE sender_id = ? AND receiver_id = ?`
    )
      .bind(requesterId, me.id)
      .run();

    return json({ success: true });
  }

  if (path === '/api/groups' && method === 'POST') {
    const body = await request.json();
    const name = String(body.name || '').trim();
    const memberIds = Array.isArray(body.member_ids) ? body.member_ids.map(Number).filter(Boolean) : [];
    if (!name) return json({ error: 'Group name is required.' }, 400);

    const now = Date.now();
    const res = await env.DB.prepare(
      'INSERT INTO groups (name, created_by, created_at) VALUES (?, ?, ?)'
    )
      .bind(name, me.id, now)
      .run();

    const groupId = res.meta.last_row_id;
    const allMembers = Array.from(new Set([me.id, ...memberIds]));
    for (const uid of allMembers) {
      await env.DB.prepare(
        'INSERT OR IGNORE INTO group_members (group_id, user_id, joined_at) VALUES (?, ?, ?)'
      )
        .bind(groupId, uid, now)
        .run();
    }

    return json({ id: groupId, name });
  }

  // Group Members List
  if (path === '/api/groups/members' && method === 'GET') {
    const groupId = Number(new URL(request.url).searchParams.get('group_id'));
    if (!groupId) return json({ error: 'group_id required' }, 400);

    const { results: members } = await env.DB.prepare(
      `SELECT u.id, u.display_name, u.username, u.phone, u.avatar_color, COALESCE(u.avatar_url, '') AS avatar_url
       FROM group_members gm
       JOIN users u ON gm.user_id = u.id
       WHERE gm.group_id = ?
       ORDER BY u.display_name ASC`
    )
      .bind(groupId)
      .all();

    const { results: allUsers } = await env.DB.prepare(
      `SELECT id, display_name, username, phone, avatar_color, COALESCE(avatar_url, '') AS avatar_url
       FROM users
       WHERE id NOT IN (SELECT user_id FROM group_members WHERE group_id = ?)
       ORDER BY display_name ASC`
    )
      .bind(groupId)
      .all();

    return json({ members: members || [], candidates: allUsers || [] });
  }

  // Add Group Member
  if (path === '/api/groups/members/add' && method === 'POST') {
    const body = await request.json();
    const groupId = Number(body.group_id);
    const userId = Number(body.user_id);
    if (!groupId || !userId) return json({ error: 'group_id and user_id required' }, 400);

    await env.DB.prepare(
      'INSERT OR IGNORE INTO group_members (group_id, user_id, joined_at) VALUES (?, ?, ?)'
    )
      .bind(groupId, userId, Date.now())
      .run();

    return json({ success: true });
  }

  // Remove Group Member
  if (path === '/api/groups/members/remove' && method === 'POST') {
    const body = await request.json();
    const groupId = Number(body.group_id);
    const userId = Number(body.user_id);
    if (!groupId || !userId) return json({ error: 'group_id and user_id required' }, 400);

    await env.DB.prepare(
      'DELETE FROM group_members WHERE group_id = ? AND user_id = ?'
    )
      .bind(groupId, userId)
      .run();

    return json({ success: true });
  }

  // Update Typing Status
  if (path === '/api/typing' && method === 'POST') {
    const body = await request.json();
    const targetKind = body.target_kind === 'group' ? 'group' : 'dm';
    const targetId = Number(body.target_id);
    if (!targetId) return json({ error: 'target_id required' }, 400);

    const now = Date.now();
    await env.DB.prepare(
      `INSERT INTO typing_status (user_id, target_kind, target_id, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(user_id, target_kind, target_id) DO UPDATE SET updated_at = excluded.updated_at`
    )
      .bind(me.id, targetKind, targetId, now)
      .run();

    return json({ success: true });
  }

  // Poll Who Is Typing in Active Chat
  if (path === '/api/typing' && method === 'GET') {
    const u = new URL(request.url);
    const targetKind = u.searchParams.get('target_kind') === 'group' ? 'group' : 'dm';
    const targetId = Number(u.searchParams.get('target_id'));
    if (!targetId) return json({ typing_users: [] });

    const cutoff = Date.now() - 4000;
    if (targetKind === 'group') {
      const { results } = await env.DB.prepare(
        `SELECT u.display_name, u.username
         FROM typing_status ts
         JOIN users u ON ts.user_id = u.id
         WHERE ts.target_kind = 'group' AND ts.target_id = ? AND ts.user_id != ? AND ts.updated_at > ?`
      )
        .bind(targetId, me.id, cutoff)
        .all();
      return json({ typing_users: results || [] });
    } else {
      const { results } = await env.DB.prepare(
        `SELECT u.display_name, u.username
         FROM typing_status ts
         JOIN users u ON ts.user_id = u.id
         WHERE ts.target_kind = 'dm' AND ts.target_id = ? AND ts.user_id = ? AND ts.updated_at > ?`
      )
        .bind(me.id, targetId, cutoff)
        .all();
      return json({ typing_users: results || [] });
    }
  }

  if (path === '/api/chats' && method === 'GET') {
    const cutoff = Date.now() - 4000;
    const { results: groupRows } = await env.DB.prepare(
      `SELECT g.id, g.name,
              (SELECT type FROM messages WHERE group_id = g.id ORDER BY id DESC LIMIT 1) AS last_type,
              (SELECT content FROM messages WHERE group_id = g.id ORDER BY id DESC LIMIT 1) AS last_content,
              (SELECT is_deleted FROM messages WHERE group_id = g.id ORDER BY id DESC LIMIT 1) AS last_deleted,
              (SELECT created_at FROM messages WHERE group_id = g.id ORDER BY id DESC LIMIT 1) AS last_time,
              (SELECT COUNT(*) FROM messages WHERE group_id = g.id AND sender_id != ? AND is_read = 0) AS unread_count,
              (SELECT COUNT(*) FROM typing_status ts WHERE ts.target_kind = 'group' AND ts.target_id = g.id AND ts.user_id != ? AND ts.updated_at > ?) AS is_typing
       FROM groups g
       JOIN group_members gm ON gm.group_id = g.id
       WHERE gm.user_id = ?
       ORDER BY COALESCE(last_time, g.created_at) DESC`
    )
      .bind(me.id, me.id, cutoff, me.id)
      .all();

    const groups = (groupRows || []).map((g) => ({
      kind: 'group',
      id: g.id,
      display_name: g.name,
      sub: 'Group Chat',
      avatar_color: '#0284c7',
      avatar_url: '',
      last_type: g.last_type,
      last_content: g.last_deleted ? 'This message was deleted' : g.last_content,
      last_time: g.last_time,
      unread_count: Number(g.unread_count || 0),
      is_typing: Number(g.is_typing || 0) > 0,
    }));

    const selfLast = await env.DB.prepare(
      `SELECT type, content, is_deleted, created_at FROM messages
       WHERE sender_id = ? AND receiver_id = ? AND group_id IS NULL
         AND created_at > COALESCE((SELECT cleared_at FROM chat_clears WHERE user_id = ? AND peer_id = ?), 0)
       ORDER BY id DESC LIMIT 1`
    )
      .bind(me.id, me.id, me.id, me.id)
      .first();

    const chats = [];
    if (selfLast) {
      chats.push({
        kind: 'dm',
        id: me.id,
        phone: me.phone,
        username: me.username,
        display_name: me.display_name + ' (You)',
        sub: '@' + me.username + ' • Self chat',
        avatar_color: me.avatar_color,
        avatar_url: me.avatar_url || '',
        last_type: selfLast.type,
        last_content: selfLast.is_deleted ? 'This message was deleted' : selfLast.content,
        last_time: selfLast.created_at,
        unread_count: 0,
        is_typing: false,
      });
    }

    const { results: dmRows } = await env.DB.prepare(
      `SELECT
        u.id, u.phone, u.username, u.display_name, u.avatar_color, COALESCE(u.avatar_url, '') AS avatar_url,
        m.type as last_type, m.content as last_content, m.is_deleted as last_deleted, m.created_at as last_time,
        (SELECT COUNT(*) FROM messages um
         WHERE um.sender_id = u.id AND um.receiver_id = ? AND um.group_id IS NULL AND um.is_read = 0) AS unread_count,
        (SELECT COUNT(*) FROM typing_status ts
         WHERE ts.target_kind = 'dm' AND ts.target_id = ? AND ts.user_id = u.id AND ts.updated_at > ?) AS is_typing
       FROM users u
       JOIN messages m ON m.id = (
         SELECT id FROM messages
         WHERE group_id IS NULL
           AND ((sender_id = ? AND receiver_id = u.id) OR (sender_id = u.id AND receiver_id = ?))
           AND created_at > COALESCE((SELECT cleared_at FROM chat_clears WHERE user_id = ? AND peer_id = u.id), 0)
         ORDER BY id DESC LIMIT 1
       )
       WHERE u.id != ?
       ORDER BY m.created_at DESC`
    )
      .bind(me.id, me.id, cutoff, me.id, me.id, me.id, me.id)
      .all();

    for (const u of dmRows || []) {
      chats.push({
        kind: 'dm',
        id: u.id,
        phone: u.phone,
        username: u.username,
        display_name: u.display_name,
        sub: '@' + u.username + ' • ' + u.phone,
        avatar_color: u.avatar_color,
        avatar_url: u.avatar_url,
        last_type: u.last_type,
        last_content: u.last_deleted ? 'This message was deleted' : u.last_content,
        last_time: u.last_time,
        unread_count: Number(u.unread_count || 0),
        is_typing: Number(u.is_typing || 0) > 0,
      });
    }

    return json({ chats: [...groups, ...chats] });
  }

  if (path === '/api/messages' && method === 'GET') {
    const u = new URL(request.url);
    const groupId = Number(u.searchParams.get('group_id'));
    const peerId = Number(u.searchParams.get('peer_id'));

    if (groupId) {
      await env.DB.prepare(
        'UPDATE messages SET is_read = 1 WHERE group_id = ? AND sender_id != ?'
      )
        .bind(groupId, me.id)
        .run();

      const { results } = await env.DB.prepare(
        `SELECT m.id, m.sender_id, m.receiver_id, m.group_id, m.reply_to_id, m.type, m.content, m.is_deleted, m.is_read, m.created_at,
                u.display_name AS sender_name,
                rm.content AS reply_content, rm.type AS reply_type, rm.is_deleted AS reply_deleted
         FROM messages m
         JOIN users u ON m.sender_id = u.id
         LEFT JOIN messages rm ON m.reply_to_id = rm.id
         WHERE m.group_id = ?
         ORDER BY m.id ASC LIMIT 200`
      )
        .bind(groupId)
        .all();

      return json({ messages: results || [] });
    }

    if (!peerId) return json({ error: 'peer_id or group_id required' }, 400);

    if (peerId !== me.id) {
      await env.DB.prepare(
        'UPDATE messages SET is_read = 1 WHERE group_id IS NULL AND sender_id = ? AND receiver_id = ?'
      )
        .bind(peerId, me.id)
        .run();
    }

    const clearRow = await env.DB.prepare(
      'SELECT cleared_at FROM chat_clears WHERE user_id = ? AND peer_id = ?'
    )
      .bind(me.id, peerId)
      .first();
    const clearedAt = clearRow ? clearRow.cleared_at : 0;

    const { results } = peerId === me.id
      ? await env.DB.prepare(
          `SELECT m.id, m.sender_id, m.receiver_id, m.group_id, m.reply_to_id, m.type, m.content, m.is_deleted, 1 AS is_read, m.created_at,
                  u.display_name AS sender_name,
                  rm.content AS reply_content, rm.type AS reply_type, rm.is_deleted AS reply_deleted
           FROM messages m
           JOIN users u ON m.sender_id = u.id
           LEFT JOIN messages rm ON m.reply_to_id = rm.id
           WHERE m.group_id IS NULL AND m.sender_id = ? AND m.receiver_id = ? AND m.created_at > ?
           ORDER BY m.id ASC LIMIT 200`
        )
          .bind(me.id, me.id, clearedAt)
          .all()
      : await env.DB.prepare(
          `SELECT m.id, m.sender_id, m.receiver_id, m.group_id, m.reply_to_id, m.type, m.content, m.is_deleted, m.is_read, m.created_at,
                  u.display_name AS sender_name,
                  rm.content AS reply_content, rm.type AS reply_type, rm.is_deleted AS reply_deleted
           FROM messages m
           JOIN users u ON m.sender_id = u.id
           LEFT JOIN messages rm ON m.reply_to_id = rm.id
           WHERE m.group_id IS NULL
             AND ((m.sender_id = ? AND m.receiver_id = ?) OR (m.sender_id = ? AND m.receiver_id = ?))
             AND m.created_at > ?
           ORDER BY m.id ASC LIMIT 200`
        )
          .bind(me.id, peerId, peerId, me.id, clearedAt)
          .all();

    return json({ messages: results || [] });
  }

  if (path === '/api/messages' && method === 'POST') {
    const body = await request.json();
    const receiverId = body.receiver_id ? Number(body.receiver_id) : null;
    const groupId = body.group_id ? Number(body.group_id) : null;
    const replyToId = body.reply_to_id ? Number(body.reply_to_id) : null;
    const type = body.type;
    const content = String(body.content || '');

    if ((!receiverId && !groupId) || !['text', 'image', 'audio'].includes(type) || !content) {
      return json({ error: 'Invalid message payload.' }, 400);
    }
    if (content.length > 950000) {
      return json({ error: 'Media file too large (keep under 700KB).' }, 413);
    }

    const now = Date.now();
    const res = await env.DB.prepare(
      `INSERT INTO messages (sender_id, receiver_id, group_id, reply_to_id, type, content, is_deleted, is_read, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 0, 0, ?)`
    )
      .bind(me.id, receiverId, groupId, replyToId, type, content, now)
      .run();

    return json({
      message: {
        id: res.meta.last_row_id,
        sender_id: me.id,
        receiver_id: receiverId,
        group_id: groupId,
        reply_to_id: replyToId,
        type,
        content,
        is_deleted: 0,
        is_read: 0,
        created_at: now,
      },
    });
  }

  if (path === '/api/messages/delete' && method === 'POST') {
    const body = await request.json();
    const msgId = Number(body.message_id);
    if (!msgId) return json({ error: 'message_id required' }, 400);

    await env.DB.prepare(
      `UPDATE messages SET is_deleted = 1, content = 'This message was deleted', type = 'text'
       WHERE id = ? AND sender_id = ?`
    )
      .bind(msgId, me.id)
      .run();

    return json({ success: true });
  }

  if (path === '/api/chats/delete' && method === 'POST') {
    const body = await request.json();
    const peerId = Number(body.peer_id);
    if (!peerId) return json({ error: 'peer_id required' }, 400);

    const now = Date.now();
    await env.DB.prepare(
      `INSERT INTO chat_clears (user_id, peer_id, cleared_at)
       VALUES (?, ?, ?)
       ON CONFLICT(user_id, peer_id) DO UPDATE SET cleared_at = excluded.cleared_at`
    )
      .bind(me.id, peerId, now)
      .run();

    return json({ success: true });
  }

  if (path === '/api/stories' && method === 'GET') {
    const now = Date.now();
    await env.DB.prepare('DELETE FROM stories WHERE expires_at <= ?').bind(now).run();

    const { results } = await env.DB.prepare(
      `SELECT s.id, s.user_id, s.media_type, s.content, s.caption, s.bg_color, s.created_at,
              u.username, u.display_name, u.avatar_color, COALESCE(u.avatar_url, '') AS avatar_url,
              (SELECT COUNT(*) FROM story_views sv WHERE sv.story_id = s.id) AS view_count,
              (SELECT COUNT(*) FROM story_likes sl WHERE sl.story_id = s.id) AS like_count,
              EXISTS(SELECT 1 FROM story_likes sl2 WHERE sl2.story_id = s.id AND sl2.user_id = ?) AS liked_by_me
       FROM stories s
       JOIN users u ON s.user_id = u.id
       WHERE s.expires_at > ?
       ORDER BY s.created_at DESC`
    )
      .bind(me.id, now)
      .all();

    const stories = [];
    for (const s of results || []) {
      const { results: likers } = await env.DB.prepare(
        `SELECT u.display_name, u.username FROM story_likes sl JOIN users u ON sl.user_id = u.id WHERE sl.story_id = ?`
      )
        .bind(s.id)
        .all();

      const { results: viewers } = await env.DB.prepare(
        `SELECT u.display_name, u.username FROM story_views sv JOIN users u ON sv.user_id = u.id WHERE sv.story_id = ?`
      )
        .bind(s.id)
        .all();

      stories.push(
        Object.assign({}, s, {
          view_count: Number(s.view_count || 0),
          like_count: Number(s.like_count || 0),
          liked_by_me: Boolean(s.liked_by_me),
          likers: likers || [],
          viewers: viewers || [],
        })
      );
    }

    return json({ stories });
  }

  if (path === '/api/stories' && method === 'POST') {
    const body = await request.json();
    const mediaType = body.media_type === 'image' ? 'image' : 'text';
    const content = String(body.content || '').trim();
    const caption = String(body.caption || '').trim();
    const bgColor = String(body.bg_color || '#008069');

    if (!content) return json({ error: 'Story content is required.' }, 400);
    if (content.length > 950000) return json({ error: 'Image too large (keep under 700KB).' }, 413);

    const now = Date.now();
    const expiresAt = now + 24 * 60 * 60 * 1000;

    await env.DB.prepare(
      `INSERT INTO stories (user_id, media_type, content, caption, bg_color, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(me.id, mediaType, content, caption, bgColor, now, expiresAt)
      .run();

    return json({ success: true });
  }

  if (path === '/api/stories/view' && method === 'POST') {
    const body = await request.json();
    const storyId = Number(body.story_id);
    if (!storyId) return json({ error: 'story_id required' }, 400);

    await env.DB.prepare(
      'INSERT OR IGNORE INTO story_views (story_id, user_id, viewed_at) VALUES (?, ?, ?)'
    )
      .bind(storyId, me.id, Date.now())
      .run();

    return json({ success: true });
  }

  if (path === '/api/stories/like' && method === 'POST') {
    const body = await request.json();
    const storyId = Number(body.story_id);
    if (!storyId) return json({ error: 'story_id required' }, 400);

    const existing = await env.DB.prepare(
      'SELECT 1 FROM story_likes WHERE story_id = ? AND user_id = ?'
    )
      .bind(storyId, me.id)
      .first();

    if (existing) {
      await env.DB.prepare('DELETE FROM story_likes WHERE story_id = ? AND user_id = ?')
        .bind(storyId, me.id)
        .run();
      return json({ liked: false });
    } else {
      await env.DB.prepare(
        'INSERT INTO story_likes (story_id, user_id, liked_at) VALUES (?, ?, ?)'
      )
        .bind(storyId, me.id, Date.now())
        .run();
      return json({ liked: true });
    }
  }

  if (path === '/api/stories/reply' && method === 'POST') {
    const body = await request.json();
    const storyId = Number(body.story_id);
    const message = String(body.message || '').trim();
    if (!storyId || !message) return json({ error: 'Reply text required.' }, 400);

    const story = await env.DB.prepare('SELECT id, user_id, media_type, content FROM stories WHERE id = ?')
      .bind(storyId)
      .first();
    if (!story) return json({ error: 'Story not found' }, 404);

    const now = Date.now();
    await env.DB.prepare(
      'INSERT INTO story_replies (story_id, user_id, message, created_at) VALUES (?, ?, ?, ?)'
    )
      .bind(storyId, me.id, message, now)
      .run();

    const preview = story.media_type === 'image' ? 'a photo story' : story.content.slice(0, 40);
    await env.DB.prepare(
      `INSERT INTO messages (sender_id, receiver_id, group_id, type, content, is_deleted, is_read, created_at)
       VALUES (?, ?, NULL, 'text', ?, 0, 0, ?)`
    )
      .bind(me.id, story.user_id, 'Replied to story (' + preview + '): ' + message, now)
      .run();

    return json({ success: true });
  }

  if (path === '/api/stories/delete' && method === 'POST') {
    const body = await request.json();
    const storyId = Number(body.story_id);
    if (!storyId) return json({ error: 'story_id required' }, 400);

    await env.DB.prepare('DELETE FROM stories WHERE id = ? AND user_id = ?')
      .bind(storyId, me.id)
      .run();
    await env.DB.prepare('DELETE FROM story_views WHERE story_id = ?').bind(storyId).run();
    await env.DB.prepare('DELETE FROM story_likes WHERE story_id = ?').bind(storyId).run();
    await env.DB.prepare('DELETE FROM story_replies WHERE story_id = ?').bind(storyId).run();

    return json({ success: true });
  }

  return json({ error: 'Not found' }, 404);
}

const HTML_APP = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Vovqra — Messaging, Groups & Stories</title>
  <script src="https://cdn.tailwindcss.com"></script>
  <script src="https://unpkg.com/lucide@latest"></script>
  <style>
    ::-webkit-scrollbar { width: 6px; height: 6px; }
    ::-webkit-scrollbar-thumb { background: rgba(156, 163, 175, 0.45); border-radius: 9999px; }
    .chat-bg {
      background-color: #efeae2;
      background-image: radial-gradient(#d4cfc6 1px, transparent 1px);
      background-size: 20px 20px;
    }
    .dark .chat-bg {
      background-color: #0b141a;
      background-image: radial-gradient(#1f2c34 1px, transparent 1px);
      background-size: 20px 20px;
    }
  </style>
</head>
<body class="bg-gray-100 dark:bg-gray-950 text-gray-900 dark:text-gray-100 h-screen overflow-hidden select-none">

  <div id="toast" class="fixed top-4 right-4 z-50 hidden px-4 py-3 rounded-xl shadow-lg text-sm font-medium text-white"></div>

  <!-- Photo Lightbox -->
  <div id="photo-lightbox" onclick="closePhotoLightbox()" class="fixed inset-0 z-50 hidden bg-black/90 flex items-center justify-center p-4 cursor-zoom-out">
    <button type="button" onclick="closePhotoLightbox()" class="fixed top-4 right-4 p-2.5 rounded-full bg-white/15 text-white hover:bg-white/25">
      <i data-lucide="x" class="w-6 h-6"></i>
    </button>
    <img id="lightbox-img" src="" onclick="event.stopPropagation()" class="max-h-[90vh] max-w-[95vw] rounded-xl object-contain shadow-2xl cursor-default" />
  </div>

  <!-- Confirm Modal -->
  <div id="confirm-modal" class="fixed inset-0 z-50 hidden bg-black/60 flex items-center justify-center p-4">
    <div class="bg-white dark:bg-gray-900 rounded-2xl max-w-sm w-full p-6 shadow-2xl border border-gray-200 dark:border-gray-800">
      <h3 id="confirm-title" class="text-lg font-bold mb-2">Confirm</h3>
      <p id="confirm-desc" class="text-sm text-gray-600 dark:text-gray-400 mb-6"></p>
      <div class="flex justify-end gap-3">
        <button type="button" onclick="closeConfirm()" class="px-4 py-2 rounded-xl text-sm font-medium bg-gray-100 dark:bg-gray-800">Cancel</button>
        <button type="button" id="confirm-yes-btn" class="px-4 py-2 rounded-xl text-sm font-medium bg-red-600 text-white hover:bg-red-700">Delete</button>
      </div>
    </div>
  </div>

  <!-- Create Group Modal -->
  <div id="group-modal" class="fixed inset-0 z-50 hidden bg-black/60 flex items-center justify-center p-4">
    <div class="bg-white dark:bg-gray-900 rounded-2xl max-w-md w-full p-6 shadow-2xl border border-gray-200 dark:border-gray-800">
      <div class="flex justify-between items-center mb-4">
        <h3 class="text-lg font-bold">New Group Chat</h3>
        <button type="button" onclick="closeGroupModal()" class="p-1 rounded-lg hover:bg-gray-100 dark:hover:bg-gray-800"><i data-lucide="x" class="w-5 h-5"></i></button>
      </div>
      <input type="text" id="group-name-input" placeholder="Group name (e.g. Squad, Studio)" class="w-full rounded-xl p-3 bg-gray-100 dark:bg-gray-800 outline-none text-sm mb-3" />
      <div class="text-xs font-semibold text-gray-500 mb-2">Select members:</div>
      <div id="group-member-list" class="max-h-48 overflow-y-auto space-y-1.5 mb-4"></div>
      <button type="button" onclick="createGroup()" class="w-full py-3 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-semibold text-sm">Create Group</button>
    </div>
  </div>

  <!-- Manage Group Members Modal -->
  <div id="manage-members-modal" class="fixed inset-0 z-50 hidden bg-black/60 flex items-center justify-center p-4">
    <div class="bg-white dark:bg-gray-900 rounded-2xl max-w-md w-full p-6 shadow-2xl border border-gray-200 dark:border-gray-800">
      <div class="flex justify-between items-center mb-4">
        <h3 class="text-lg font-bold">Manage Group Members</h3>
        <button type="button" onclick="closeManageMembersModal()" class="p-1 rounded-lg hover:bg-gray-100 dark:hover:bg-gray-800"><i data-lucide="x" class="w-5 h-5"></i></button>
      </div>
      <div class="text-xs font-bold uppercase text-gray-400 mb-2">Current Members</div>
      <div id="current-members-list" class="max-h-40 overflow-y-auto divide-y divide-gray-100 dark:divide-gray-800 mb-4"></div>
      <div class="text-xs font-bold uppercase text-gray-400 mb-2">Add People to Group</div>
      <div id="candidate-members-list" class="max-h-40 overflow-y-auto divide-y divide-gray-100 dark:divide-gray-800"></div>
    </div>
  </div>

  <!-- Create Story Modal -->
  <div id="story-modal" class="fixed inset-0 z-50 hidden bg-black/70 flex items-center justify-center p-4">
    <div class="bg-white dark:bg-gray-900 rounded-2xl max-w-md w-full p-6 shadow-2xl border border-gray-200 dark:border-gray-800">
      <div class="flex justify-between items-center mb-4">
        <h3 class="text-lg font-bold">Post a 24h Story</h3>
        <button type="button" onclick="closeStoryModal()" class="p-1 rounded-lg hover:bg-gray-100 dark:hover:bg-gray-800"><i data-lucide="x" class="w-5 h-5"></i></button>
      </div>
      <div class="flex gap-2 mb-4">
        <button type="button" id="tab-text-story" onclick="setStoryType('text')" class="flex-1 py-2 rounded-xl text-sm font-semibold bg-emerald-600 text-white">Text Status</button>
        <button type="button" id="tab-img-story" onclick="setStoryType('image')" class="flex-1 py-2 rounded-xl text-sm font-semibold bg-gray-100 dark:bg-gray-800">Photo Story</button>
      </div>
      <div id="story-text-box">
        <textarea id="story-text-input" rows="4" placeholder="What is on your mind?" class="w-full rounded-xl p-3 bg-gray-100 dark:bg-gray-800 outline-none text-sm mb-3"></textarea>
        <div class="flex items-center gap-2 mb-4">
          <span class="text-xs text-gray-500">Background:</span>
          <button type="button" onclick="pickStoryColor('#008069')" class="w-6 h-6 rounded-full bg-[#008069]"></button>
          <button type="button" onclick="pickStoryColor('#2563eb')" class="w-6 h-6 rounded-full bg-[#2563eb]"></button>
          <button type="button" onclick="pickStoryColor('#7c3aed')" class="w-6 h-6 rounded-full bg-[#7c3aed]"></button>
          <button type="button" onclick="pickStoryColor('#db2777')" class="w-6 h-6 rounded-full bg-[#db2777]"></button>
          <button type="button" onclick="pickStoryColor('#111827')" class="w-6 h-6 rounded-full bg-[#111827]"></button>
        </div>
      </div>
      <div id="story-img-box" class="hidden">
        <label class="flex flex-col items-center justify-center border-2 border-dashed border-gray-300 dark:border-gray-700 rounded-xl p-6 cursor-pointer hover:border-emerald-500 mb-3">
          <i data-lucide="image-plus" class="w-8 h-8 text-emerald-600 mb-2"></i>
          <span id="story-file-label" class="text-xs text-gray-500">Click to choose a photo</span>
          <input type="file" id="story-file-input" accept="image/*" class="hidden" onchange="previewStoryImg(event)" />
        </label>
        <input type="text" id="story-caption-input" placeholder="Add a caption (optional)..." class="w-full rounded-xl p-3 bg-gray-100 dark:bg-gray-800 outline-none text-sm mb-3" />
      </div>
      <button type="button" onclick="submitStory()" class="w-full py-3 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-semibold text-sm">Share Story</button>
    </div>
  </div>

  <!-- Full-Screen Story Viewer -->
  <div id="story-viewer" class="fixed inset-0 z-50 hidden bg-black flex flex-col justify-between p-4 text-white">
    <div class="w-full max-w-md mx-auto">
      <div class="w-full h-1 bg-white/30 rounded-full overflow-hidden mb-3">
        <div id="story-progress" class="h-full bg-white w-0"></div>
      </div>
      <div class="flex items-center justify-between">
        <div class="flex items-center gap-3">
          <div id="viewer-avatar" class="w-10 h-10 rounded-full flex items-center justify-center font-bold text-sm overflow-hidden"></div>
          <div>
            <div id="viewer-name" class="font-semibold text-sm"></div>
            <div id="viewer-time" class="text-xs text-white/70"></div>
          </div>
        </div>
        <div class="flex items-center gap-2">
          <button type="button" id="viewer-delete-btn" onclick="deleteCurrentStory()" class="hidden p-2 rounded-full bg-red-600/80 hover:bg-red-600" title="Delete Story">
            <i data-lucide="trash-2" class="w-4 h-4"></i>
          </button>
          <button type="button" onclick="closeStoryViewer()" class="p-2 rounded-full bg-white/10 hover:bg-white/20">
            <i data-lucide="x" class="w-5 h-5"></i>
          </button>
        </div>
      </div>
    </div>

    <div id="viewer-body" class="flex-1 flex flex-col items-center justify-center max-w-md mx-auto w-full text-center px-4 my-2 overflow-y-auto"></div>

    <div class="w-full max-w-md mx-auto space-y-3">
      <div id="viewer-caption" class="text-center text-sm font-medium"></div>
      <div id="viewer-insights" class="bg-black/45 rounded-2xl p-3 text-xs space-y-1">
        <div id="viewer-stats-line" class="font-semibold"></div>
        <div id="viewer-likers-line" class="text-white/80"></div>
        <div id="viewer-viewers-line" class="text-white/70"></div>
      </div>
      <div class="flex items-center gap-2">
        <button type="button" id="viewer-like-btn" onclick="toggleLikeCurrentStory()" class="flex items-center gap-1.5 px-3.5 py-2.5 rounded-full bg-white/15 hover:bg-white/25 text-sm font-semibold">
          <i data-lucide="heart" class="w-4 h-4"></i>
          <span id="viewer-like-count">0</span>
        </button>
        <input type="text" id="story-reply-input" placeholder="Reply to story..." class="flex-1 px-4 py-2.5 rounded-full bg-white/15 text-white placeholder-white/60 outline-none text-sm" />
        <button type="button" onclick="sendStoryReply()" class="p-2.5 rounded-full bg-emerald-600 hover:bg-emerald-700 text-white">
          <i data-lucide="send" class="w-4 h-4"></i>
        </button>
      </div>
    </div>
  </div>

  <!-- AUTH VIEW -->
  <div id="auth-screen" class="h-full flex items-center justify-center p-4">
    <div class="bg-white dark:bg-gray-900 w-full max-w-md rounded-3xl shadow-xl border border-gray-200 dark:border-gray-800 p-8">
      <div class="flex items-center gap-3 mb-6">
        <div class="w-12 h-12 rounded-2xl bg-emerald-600 flex items-center justify-center text-white shadow-lg">
          <i data-lucide="message-circle" class="w-7 h-7"></i>
        </div>
        <div>
          <h1 class="text-2xl font-extrabold tracking-tight">Vovqra</h1>
          <p class="text-xs text-gray-500">Phone accounts, groups, voice notes & stories</p>
        </div>
      </div>

      <div class="flex bg-gray-100 dark:bg-gray-800 p-1 rounded-xl mb-6">
        <button type="button" id="btn-show-login" onclick="toggleAuthMode('login')" class="flex-1 py-2 rounded-lg text-sm font-semibold bg-white dark:bg-gray-900 shadow">Sign In</button>
        <button type="button" id="btn-show-register" onclick="toggleAuthMode('register')" class="flex-1 py-2 rounded-lg text-sm font-semibold text-gray-500">Create Account</button>
      </div>

      <form id="auth-form" onsubmit="handleAuth(event)" class="space-y-4">
        <div>
          <label class="block text-xs font-semibold text-gray-500 mb-1">Phone Number (with country code)</label>
          <input type="tel" id="auth-phone" placeholder="+254712345678" required class="w-full px-4 py-3 rounded-xl bg-gray-100 dark:bg-gray-800 outline-none text-sm focus:ring-2 focus:ring-emerald-500" />
        </div>
        <div id="register-fields" class="space-y-4 hidden">
          <div>
            <label class="block text-xs font-semibold text-gray-500 mb-1">Unique Username</label>
            <div class="relative">
              <span class="absolute left-4 top-3 text-gray-400 text-sm">@</span>
              <input type="text" id="auth-username" placeholder="alex_ke" class="w-full pl-8 pr-4 py-3 rounded-xl bg-gray-100 dark:bg-gray-800 outline-none text-sm focus:ring-2 focus:ring-emerald-500" />
            </div>
          </div>
          <div>
            <label class="block text-xs font-semibold text-gray-500 mb-1">Display Name</label>
            <input type="text" id="auth-name" placeholder="Alex Mwangi" class="w-full px-4 py-3 rounded-xl bg-gray-100 dark:bg-gray-800 outline-none text-sm focus:ring-2 focus:ring-emerald-500" />
          </div>
        </div>
        <div>
          <label class="block text-xs font-semibold text-gray-500 mb-1">Account PIN / Password</label>
          <input type="password" id="auth-pass" placeholder="••••••" required class="w-full px-4 py-3 rounded-xl bg-gray-100 dark:bg-gray-800 outline-none text-sm focus:ring-2 focus:ring-emerald-500" />
        </div>
        <button type="submit" class="w-full py-3.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-sm shadow-lg transition">Continue to Vovqra</button>
      </form>
    </div>
  </div>

  <!-- MAIN MESSENGER VIEW -->
  <div id="app-screen" class="hidden h-full flex max-w-6xl mx-auto bg-white dark:bg-gray-900 shadow-2xl">
    <aside id="sidebar" class="w-full md:w-96 border-r border-gray-200 dark:border-gray-800 flex flex-col h-full">
      <div class="p-3.5 bg-gray-50 dark:bg-gray-900 border-b border-gray-200 dark:border-gray-800 flex items-center justify-between">
        <div class="flex items-center gap-3 min-w-0">
          <label class="relative cursor-pointer shrink-0" title="Update Profile Picture">
            <div id="my-avatar" class="w-11 h-11 rounded-full flex items-center justify-center text-white font-bold text-sm overflow-hidden"></div>
            <span class="absolute -bottom-0.5 -right-0.5 w-5 h-5 rounded-full bg-emerald-600 text-white flex items-center justify-center shadow">
              <i data-lucide="camera" class="w-3 h-3"></i>
            </span>
            <input type="file" accept="image/*" class="hidden" onchange="updateProfileAvatar(event)" />
          </label>
          <div class="min-w-0">
            <div id="my-display-name" class="font-bold text-sm truncate"></div>
            <div id="my-username" class="text-xs text-emerald-600 font-medium truncate"></div>
          </div>
        </div>
        <div class="flex items-center gap-0.5 shrink-0">
          <button type="button" onclick="openGroupModal()" title="Create Group" class="p-2 rounded-full hover:bg-gray-200 dark:hover:bg-gray-800 text-sky-600">
            <i data-lucide="users" class="w-5 h-5"></i>
          </button>
          <button type="button" onclick="openStoryModal()" title="Post Story" class="p-2 rounded-full hover:bg-gray-200 dark:hover:bg-gray-800 text-emerald-600">
            <i data-lucide="plus-circle" class="w-5 h-5"></i>
          </button>
          <button type="button" onclick="toggleTheme()" title="Toggle Theme" class="p-2 rounded-full hover:bg-gray-200 dark:hover:bg-gray-800">
            <i data-lucide="moon" class="w-5 h-5"></i>
          </button>
          <button type="button" onclick="logout()" title="Logout" class="p-2 rounded-full hover:bg-gray-200 dark:hover:bg-gray-800 text-red-500">
            <i data-lucide="log-out" class="w-5 h-5"></i>
          </button>
        </div>
      </div>

      <div class="grid grid-cols-2 border-b border-gray-200 dark:border-gray-800 bg-gray-50/60 dark:bg-gray-900/60">
        <button type="button" id="nav-tab-chats" onclick="switchSidebarTab('chats')" class="py-2.5 text-xs font-bold border-b-2 border-emerald-600 text-emerald-600">Chats</button>
        <button type="button" id="nav-tab-people" onclick="switchSidebarTab('people')" class="py-2.5 text-xs font-bold border-b-2 border-transparent text-gray-500">People & Friends</button>
      </div>

      <div id="sidebar-chats-tab" class="flex-1 flex flex-col min-h-0">
        <div class="p-3 border-b border-gray-200 dark:border-gray-800">
          <div class="flex items-center justify-between mb-2">
            <span class="text-[11px] font-bold uppercase tracking-wider text-gray-400">Stories (24h)</span>
            <button type="button" onclick="openStoryModal()" class="text-xs text-emerald-600 font-semibold hover:underline">+ Add</button>
          </div>
          <div id="stories-bar" class="flex gap-2.5 overflow-x-auto pb-1"></div>
        </div>

        <div class="p-2.5 border-b border-gray-200 dark:border-gray-800 flex gap-2">
          <div class="relative flex-1">
            <i data-lucide="search" class="w-4 h-4 absolute left-3 top-2.5 text-gray-400"></i>
            <input type="text" id="chat-filter-input" oninput="renderChatList()" placeholder="Filter chats..." class="w-full pl-9 pr-3 py-1.5 rounded-xl bg-gray-100 dark:bg-gray-800 text-xs outline-none" />
          </div>
          <button type="button" onclick="openSelfChat()" class="px-2.5 py-1.5 rounded-xl bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 text-xs font-semibold shrink-0">
            Self Chat
          </button>
        </div>

        <div id="chat-list" class="flex-1 overflow-y-auto divide-y divide-gray-100 dark:divide-gray-800/60"></div>
      </div>

      <div id="sidebar-people-tab" class="hidden flex-1 flex flex-col min-h-0">
        <div class="p-3 border-b border-gray-200 dark:border-gray-800">
          <input type="text" id="people-search-input" oninput="loadPeople()" placeholder="Search users by @username or phone..." class="w-full px-3.5 py-2 rounded-xl bg-gray-100 dark:bg-gray-800 text-xs outline-none" />
        </div>
        <div id="people-list" class="flex-1 overflow-y-auto divide-y divide-gray-100 dark:divide-gray-800/60"></div>
      </div>
    </aside>

    <main id="chat-panel" class="hidden md:flex flex-1 flex-col h-full chat-bg">
      <div id="no-chat-selected" class="flex-1 flex flex-col items-center justify-center text-center p-8">
        <div class="w-20 h-20 rounded-3xl bg-emerald-600/10 text-emerald-600 flex items-center justify-center mb-4">
          <i data-lucide="messages-square" class="w-10 h-10"></i>
        </div>
        <h2 class="text-xl font-bold mb-1">Welcome to Vovqra</h2>
        <p class="text-sm text-gray-500 max-w-xs">Open People & Friends to add friends, create a group, or tap Self Chat to test messaging.</p>
      </div>

      <div id="active-chat-box" class="hidden flex-1 flex flex-col h-full">
        <header class="px-4 py-3 bg-white dark:bg-gray-900 border-b border-gray-200 dark:border-gray-800 flex items-center justify-between">
          <div class="flex items-center gap-3 min-w-0">
            <button type="button" onclick="closeMobileChat()" class="md:hidden p-1.5 rounded-lg hover:bg-gray-100 dark:hover:bg-gray-800">
              <i data-lucide="arrow-left" class="w-5 h-5"></i>
            </button>
            <div id="peer-avatar" class="w-10 h-10 rounded-full shrink-0 flex items-center justify-center text-white font-bold text-sm overflow-hidden"></div>
            <div class="min-w-0">
              <div id="peer-name" class="font-bold text-sm truncate"></div>
              <div id="peer-sub" class="text-xs text-gray-500 truncate"></div>
              <div id="typing-indicator" class="text-xs font-semibold text-emerald-600 hidden">Typing...</div>
            </div>
          </div>
          <div class="flex items-center gap-2 shrink-0">
            <button type="button" id="manage-members-btn" onclick="openManageMembersModal()" class="hidden items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-semibold text-sky-700 bg-sky-50 dark:bg-sky-950/40 hover:bg-sky-100">
              <i data-lucide="user-plus" class="w-4 h-4"></i>
              <span>Members</span>
            </button>
            <button type="button" id="delete-chat-btn" onclick="promptDeleteChat()" class="flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-semibold text-red-600 bg-red-50 dark:bg-red-950/40 hover:bg-red-100">
              <i data-lucide="trash-2" class="w-4 h-4"></i>
              <span>Delete Chat</span>
            </button>
          </div>
        </header>

        <div id="messages-area" class="flex-1 overflow-y-auto p-4 space-y-2.5 flex flex-col"></div>

        <div id="reply-banner" class="hidden px-4 py-2 bg-emerald-50 dark:bg-emerald-950/60 border-t border-emerald-200 dark:border-emerald-800 flex items-center justify-between text-xs">
          <div class="truncate pr-2">
            <span class="font-bold text-emerald-700 dark:text-emerald-300">Replying to: </span>
            <span id="reply-banner-text"></span>
          </div>
          <button type="button" onclick="clearReplyTarget()" class="p-1 rounded hover:bg-black/10"><i data-lucide="x" class="w-4 h-4"></i></button>
        </div>

        <form onsubmit="sendTextMessage(event)" class="p-3 bg-white dark:bg-gray-900 border-t border-gray-200 dark:border-gray-800 flex items-center gap-2">
          <label class="p-2.5 rounded-full hover:bg-gray-100 dark:hover:bg-gray-800 cursor-pointer text-gray-600 dark:text-gray-300" title="Send Image">
            <i data-lucide="image" class="w-5 h-5"></i>
            <input type="file" id="chat-img-input" accept="image/*" class="hidden" onchange="sendImageMessage(event)" />
          </label>
          <input type="text" id="msg-text-input" oninput="notifyTyping()" placeholder="Message..." autocomplete="off" class="flex-1 px-4 py-2.5 rounded-full bg-gray-100 dark:bg-gray-800 text-sm outline-none" />
          <button type="button" id="voice-btn" onclick="toggleVoiceRecord()" title="Record Voice Note" class="p-2.5 rounded-full hover:bg-gray-100 dark:hover:bg-gray-800 text-gray-600 dark:text-gray-300">
            <i data-lucide="mic" class="w-5 h-5"></i>
          </button>
          <button type="submit" class="p-2.5 rounded-full bg-emerald-600 hover:bg-emerald-700 text-white shadow-md">
            <i data-lucide="send" class="w-5 h-5"></i>
          </button>
        </form>
      </div>
    </main>
  </div>

  <script>
    let authMode = 'login';
    let token = localStorage.getItem('vovqra_token') || '';
    let currentUser = null;
    let activeChat = null;
    let replyTarget = null;
    let pollTimer = null;
    let storyType = 'text';
    let storyColor = '#008069';
    let storyImageBase64 = '';
    let mediaRecorder = null;
    let audioChunks = [];
    let isRecording = false;
    let chatsCache = [];
    let peopleCache = [];
    let storyCache = [];
    let messageCache = {};
    let activeStoryId = null;
    let lastTypingPing = 0;

    if (window.lucide) window.lucide.createIcons();

    function showToast(msg, isError) {
      const el = document.getElementById('toast');
      el.textContent = msg;
      el.className = 'fixed top-4 right-4 z-50 px-4 py-3 rounded-xl shadow-lg text-sm font-medium text-white ' + (isError ? 'bg-red-600' : 'bg-emerald-600');
      el.classList.remove('hidden');
      setTimeout(() => el.classList.add('hidden'), 3200);
    }

    function toggleTheme() {
      document.documentElement.classList.toggle('dark');
    }

    function openPhotoLightbox(src) {
      document.getElementById('lightbox-img').src = src;
      document.getElementById('photo-lightbox').classList.remove('hidden');
    }

    function closePhotoLightbox() {
      document.getElementById('photo-lightbox').classList.add('hidden');
    }

    function avatarHtml(name, color, avatarUrl) {
      if (avatarUrl) {
        return '<img src="' + avatarUrl + '" class="w-full h-full object-cover" />';
      }
      return '<span>' + escapeHTML((name || 'V').slice(0, 2).toUpperCase()) + '</span>';
    }

    function toggleAuthMode(mode) {
      authMode = mode;
      const isReg = mode === 'register';
      document.getElementById('register-fields').classList.toggle('hidden', !isReg);
      document.getElementById('auth-username').required = isReg;
      document.getElementById('auth-name').required = isReg;
      document.getElementById('btn-show-login').className = !isReg
        ? 'flex-1 py-2 rounded-lg text-sm font-semibold bg-white dark:bg-gray-900 shadow'
        : 'flex-1 py-2 rounded-lg text-sm font-semibold text-gray-500';
      document.getElementById('btn-show-register').className = isReg
        ? 'flex-1 py-2 rounded-lg text-sm font-semibold bg-white dark:bg-gray-900 shadow'
        : 'flex-1 py-2 rounded-lg text-sm font-semibold text-gray-500';
    }

    async function api(path, options = {}) {
      const headers = Object.assign({ 'Content-Type': 'application/json' }, options.headers || {});
      if (token) headers['Authorization'] = 'Bearer ' + token;
      const res = await fetch(path, Object.assign({}, options, { headers }));
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Request failed');
      return data;
    }

    async function handleAuth(e) {
      e.preventDefault();
      const phone = document.getElementById('auth-phone').value.trim();
      const password = document.getElementById('auth-pass').value;
      try {
        const payload = { phone, password };
        let endpoint = '/api/login';
        if (authMode === 'register') {
          endpoint = '/api/register';
          payload.username = document.getElementById('auth-username').value.trim();
          payload.display_name = document.getElementById('auth-name').value.trim();
        }
        const data = await api(endpoint, { method: 'POST', body: JSON.stringify(payload) });
        token = data.token;
        localStorage.setItem('vovqra_token', token);
        currentUser = data.user;
        enterApp();
      } catch (err) {
        showToast(err.message, true);
      }
    }

    function logout() {
      localStorage.removeItem('vovqra_token');
      token = '';
      currentUser = null;
      if (pollTimer) clearInterval(pollTimer);
      document.getElementById('app-screen').classList.add('hidden');
      document.getElementById('auth-screen').classList.remove('hidden');
    }

    async function init() {
      if (!token) return;
      try {
        const data = await api('/api/me');
        currentUser = data.user;
        enterApp();
      } catch {
        logout();
      }
    }

    function enterApp() {
      document.getElementById('auth-screen').classList.add('hidden');
      document.getElementById('app-screen').classList.remove('hidden');
      renderMyHeader();
      loadPeople().catch(() => {});
      refreshAll();
      if (pollTimer) clearInterval(pollTimer);
      pollTimer = setInterval(refreshAll, 2500);
    }

    function renderMyHeader() {
      const av = document.getElementById('my-avatar');
      av.style.backgroundColor = currentUser.avatar_color;
      av.innerHTML = avatarHtml(currentUser.display_name, currentUser.avatar_color, currentUser.avatar_url);
      document.getElementById('my-display-name').textContent = currentUser.display_name;
      document.getElementById('my-username').textContent = '@' + currentUser.username + ' • ' + currentUser.phone;
    }

    function updateProfileAvatar(e) {
      const file = e.target.files[0];
      if (!file) return;
      compressImage(file, async (b64) => {
        try {
          await api('/api/profile/avatar', { method: 'POST', body: JSON.stringify({ avatar_url: b64 }) });
          currentUser.avatar_url = b64;
          renderMyHeader();
          showToast('Profile picture updated!');
        } catch (err) {
          showToast(err.message, true);
        }
      });
      e.target.value = '';
    }

    function switchSidebarTab(tab) {
      const isChats = tab === 'chats';
      document.getElementById('sidebar-chats-tab').classList.toggle('hidden', !isChats);
      document.getElementById('sidebar-people-tab').classList.toggle('hidden', isChats);
      document.getElementById('nav-tab-chats').className = isChats
        ? 'py-2.5 text-xs font-bold border-b-2 border-emerald-600 text-emerald-600'
        : 'py-2.5 text-xs font-bold border-b-2 border-transparent text-gray-500';
      document.getElementById('nav-tab-people').className = !isChats
        ? 'py-2.5 text-xs font-bold border-b-2 border-emerald-600 text-emerald-600'
        : 'py-2.5 text-xs font-bold border-b-2 border-transparent text-gray-500';
      if (!isChats) loadPeople();
    }

    async function refreshAll() {
      await Promise.all([
        loadChats(),
        loadStories(),
        activeChat ? loadMessages(false) : Promise.resolve(),
        activeChat ? pollTyping() : Promise.resolve(),
      ]);
    }

    async function notifyTyping() {
      if (!activeChat) return;
      const now = Date.now();
      if (now - lastTypingPing < 1800) return;
      lastTypingPing = now;
      await api('/api/typing', {
        method: 'POST',
        body: JSON.stringify({ target_kind: activeChat.kind, target_id: activeChat.id }),
      }).catch(() => {});
    }

    async function pollTyping() {
      if (!activeChat) return;
      const data = await api('/api/typing?target_kind=' + activeChat.kind + '&target_id=' + activeChat.id).catch(() => ({ typing_users: [] }));
      const users = data.typing_users || [];
      const el = document.getElementById('typing-indicator');
      if (users.length > 0) {
        el.textContent = users.length === 1 ? users[0].display_name + ' is typing...' : 'Several people are typing...';
        el.classList.remove('hidden');
      } else {
        el.classList.add('hidden');
      }
    }

    function openSelfChat() {
      openChat({
        kind: 'dm',
        id: currentUser.id,
        display_name: currentUser.display_name + ' (You)',
        sub: '@' + currentUser.username + ' • Self chat',
        avatar_color: currentUser.avatar_color,
        avatar_url: currentUser.avatar_url || '',
      });
    }

    async function loadChats() {
      const data = await api('/api/chats');
      chatsCache = data.chats || [];
      renderChatList();
    }

    function renderChatList() {
      const q = (document.getElementById('chat-filter-input').value || '').trim().toLowerCase();
      const filtered = q
        ? chatsCache.filter((c) => (c.display_name || '').toLowerCase().includes(q) || (c.sub || '').toLowerCase().includes(q))
        : chatsCache;
      const list = document.getElementById('chat-list');

      if (!filtered.length) {
        list.innerHTML = '<div class="p-6 text-center text-xs text-gray-400">No chats yet. Tap Self Chat or open People & Friends.</div>';
        return;
      }

      list.innerHTML = filtered.map((c) => {
        const preview = c.is_typing
          ? '<span class="text-emerald-600 font-semibold">Typing...</span>'
          : c.last_content === 'This message was deleted'
            ? 'This message was deleted'
            : c.last_type === 'image' ? 'Photo'
            : c.last_type === 'audio' ? 'Voice note'
            : escapeHTML(c.last_content || '');

        const isActive = activeChat && activeChat.kind === c.kind && activeChat.id === c.id;
        const badge = c.unread_count > 0
          ? '<span class="ml-2 px-2 py-0.5 rounded-full bg-emerald-600 text-white text-[11px] font-bold">' + c.unread_count + '</span>'
          : '';

        return '<div onclick="openChatByKey(\'' + c.kind + '\',' + c.id + ')" class="p-3.5 flex items-center gap-3 hover:bg-gray-50 dark:hover:bg-gray-800/50 cursor-pointer ' + (isActive ? 'bg-emerald-50 dark:bg-emerald-950/30' : '') + '">' +
          '<div class="w-11 h-11 rounded-full shrink-0 flex items-center justify-center text-white font-bold text-sm overflow-hidden" style="background:' + c.avatar_color + '">' + avatarHtml(c.display_name, c.avatar_color, c.avatar_url) + '</div>' +
          '<div class="flex-1 min-w-0"><div class="flex justify-between items-center"><span class="font-semibold text-sm truncate">' + escapeHTML(c.display_name) + '</span><span class="text-[11px] text-gray-400">' + (c.last_time ? formatTime(c.last_time) : '') + '</span></div>' +
          '<div class="flex items-center justify-between mt-0.5"><span class="text-xs text-gray-500 truncate">' + preview + '</span>' + badge + '</div></div></div>';
      }).join('');
    }

    function openChatByKey(kind, id) {
      const found = chatsCache.find((c) => c.kind === kind && c.id === id);
      if (found) openChat(found);
    }

    async function loadPeople() {
      const q = (document.getElementById('people-search-input').value || '').trim();
      const data = await api('/api/people?q=' + encodeURIComponent(q));
      peopleCache = data.people || [];
      const box = document.getElementById('people-list');

      if (!peopleCache.length) {
        box.innerHTML = '<div class="p-6 text-center text-xs text-gray-400">No other users found yet.</div>';
        return;
      }

      box.innerHTML = peopleCache.map((u) => {
        let actionBtn = '';
        if (u.req_status === 'accepted') {
          actionBtn = '<span class="text-[11px] font-semibold text-emerald-600 px-2 py-1 rounded-lg bg-emerald-50 dark:bg-emerald-950/40">Friends</span>';
        } else if (u.req_status === 'pending' && Number(u.req_sender_id) !== currentUser.id) {
          actionBtn = '<button type="button" onclick="event.stopPropagation(); acceptFriend(' + u.id + ')" class="px-2.5 py-1 rounded-lg bg-emerald-600 text-white text-xs font-semibold">Accept</button>';
        } else if (u.req_status === 'pending') {
          actionBtn = '<span class="text-[11px] text-gray-400">Requested</span>';
        } else {
          actionBtn = '<button type="button" onclick="event.stopPropagation(); sendFriendRequest(' + u.id + ')" class="px-2.5 py-1 rounded-lg bg-gray-100 dark:bg-gray-800 hover:bg-emerald-600 hover:text-white text-xs font-semibold">Add Friend</button>';
        }

        return '<div onclick="openDmWithUser(' + u.id + ')" class="p-3 flex items-center justify-between gap-2 hover:bg-gray-50 dark:hover:bg-gray-800/50 cursor-pointer">' +
          '<div class="flex items-center gap-3 min-w-0">' +
          '<div class="w-10 h-10 rounded-full shrink-0 flex items-center justify-center text-white font-bold text-xs overflow-hidden" style="background:' + u.avatar_color + '">' + avatarHtml(u.display_name, u.avatar_color, u.avatar_url) + '</div>' +
          '<div class="min-w-0"><div class="text-sm font-semibold truncate">' + escapeHTML(u.display_name) + '</div>' +
          '<div class="text-xs text-gray-500 truncate">@' + escapeHTML(u.username) + ' • ' + escapeHTML(u.phone) + '</div></div></div>' +
          '<div class="shrink-0">' + actionBtn + '</div></div>';
      }).join('');
    }

    function openDmWithUser(userId) {
      const u = peopleCache.find((x) => x.id === userId);
      if (!u) return;
      switchSidebarTab('chats');
      openChat({
        kind: 'dm',
        id: u.id,
        display_name: u.display_name,
        sub: '@' + u.username + ' • ' + u.phone,
        avatar_color: u.avatar_color,
        avatar_url: u.avatar_url || '',
      });
    }

    async function sendFriendRequest(userId) {
      await api('/api/friends/request', { method: 'POST', body: JSON.stringify({ user_id: userId }) });
      showToast('Friend request sent!');
      loadPeople();
    }

    async function acceptFriend(userId) {
      await api('/api/friends/accept', { method: 'POST', body: JSON.stringify({ user_id: userId }) });
      showToast('Friend request accepted!');
      loadPeople();
    }

    function openGroupModal() {
      document.getElementById('group-name-input').value = '';
      const container = document.getElementById('group-member-list');
      container.innerHTML = peopleCache.length
        ? peopleCache.map((u) =>
            '<label class="flex items-center gap-2.5 p-2 rounded-xl hover:bg-gray-100 dark:hover:bg-gray-800 cursor-pointer text-sm">' +
            '<input type="checkbox" value="' + u.id + '" class="group-member-cb rounded" />' +
            '<span>' + escapeHTML(u.display_name) + ' <span class="text-xs text-gray-400">@' + escapeHTML(u.username) + '</span></span></label>'
          ).join('')
        : '<div class="text-xs text-gray-400">Open People & Friends first to load users.</div>';
      document.getElementById('group-modal').classList.remove('hidden');
    }

    function closeGroupModal() {
      document.getElementById('group-modal').classList.add('hidden');
    }

    async function createGroup() {
      const name = document.getElementById('group-name-input').value.trim();
      const memberIds = Array.from(document.querySelectorAll('.group-member-cb:checked')).map((el) => Number(el.value));
      try {
        const grp = await api('/api/groups', { method: 'POST', body: JSON.stringify({ name, member_ids: memberIds }) });
        closeGroupModal();
        showToast('Group created!');
        await loadChats();
        openChat({
          kind: 'group',
          id: grp.id,
          display_name: grp.name,
          sub: 'Group Chat',
          avatar_color: '#0284c7',
          avatar_url: '',
        });
      } catch (err) {
        showToast(err.message, true);
      }
    }

    async function openManageMembersModal() {
      if (!activeChat || activeChat.kind !== 'group') return;
      const data = await api('/api/groups/members?group_id=' + activeChat.id);
      const members = data.members || [];
      const candidates = data.candidates || [];

      document.getElementById('current-members-list').innerHTML = members.map((m) =>
        '<div class="py-2 flex items-center justify-between text-sm">' +
        '<div><span class="font-semibold">' + escapeHTML(m.display_name) + '</span> <span class="text-xs text-gray-400">@' + escapeHTML(m.username) + '</span></div>' +
        (m.id !== currentUser.id
          ? '<button type="button" onclick="removeGroupMember(' + m.id + ')" class="text-xs font-semibold text-red-600 hover:underline">Remove</button>'
          : '<span class="text-xs text-gray-400">You</span>') +
        '</div>'
      ).join('');

      document.getElementById('candidate-members-list').innerHTML = candidates.length
        ? candidates.map((c) =>
            '<div class="py-2 flex items-center justify-between text-sm">' +
            '<div><span class="font-semibold">' + escapeHTML(c.display_name) + '</span> <span class="text-xs text-gray-400">@' + escapeHTML(c.username) + '</span></div>' +
            '<button type="button" onclick="addGroupMember(' + c.id + ')" class="px-2.5 py-1 rounded-lg bg-emerald-600 text-white text-xs font-semibold">Add</button>' +
            '</div>'
          ).join('')
        : '<div class="py-2 text-xs text-gray-400">Everyone is already in this group.</div>';

      document.getElementById('manage-members-modal').classList.remove('hidden');
    }

    function closeManageMembersModal() {
      document.getElementById('manage-members-modal').classList.add('hidden');
    }

    async function addGroupMember(userId) {
      await api('/api/groups/members/add', { method: 'POST', body: JSON.stringify({ group_id: activeChat.id, user_id: userId }) });
      showToast('Member added');
      openManageMembersModal();
    }

    async function removeGroupMember(userId) {
      await api('/api/groups/members/remove', { method: 'POST', body: JSON.stringify({ group_id: activeChat.id, user_id: userId }) });
      showToast('Member removed');
      openManageMembersModal();
    }

    function openChat(chat) {
      activeChat = chat;
      clearReplyTarget();
      document.getElementById('sidebar').classList.add('hidden', 'md:flex');
      document.getElementById('chat-panel').classList.remove('hidden');
      document.getElementById('chat-panel').classList.add('flex');
      document.getElementById('no-chat-selected').classList.add('hidden');
      document.getElementById('active-chat-box').classList.remove('hidden');

      const av = document.getElementById('peer-avatar');
      av.style.backgroundColor = chat.avatar_color;
      av.innerHTML = avatarHtml(chat.display_name, chat.avatar_color, chat.avatar_url);
      document.getElementById('peer-name').textContent = chat.display_name;
      document.getElementById('peer-sub').textContent = chat.sub || '';
      document.getElementById('manage-members-btn').classList.toggle('hidden', chat.kind !== 'group');
      document.getElementById('manage-members-btn').classList.toggle('flex', chat.kind === 'group');
      document.getElementById('delete-chat-btn').classList.toggle('hidden', chat.kind === 'group');

      loadMessages(true);
      pollTyping();
      loadChats();
    }

    function closeMobileChat() {
      activeChat = null;
      document.getElementById('sidebar').classList.remove('hidden');
      document.getElementById('chat-panel').classList.add('hidden');
    }

    function setReplyTarget(msgId) {
      const m = messageCache[msgId];
      if (!m) return;
      const previewText = m.is_deleted ? 'This message was deleted' : (m.type === 'image' ? 'Photo' : m.content);
      replyTarget = { id: msgId, text: previewText };
      document.getElementById('reply-banner-text').textContent = previewText;
      document.getElementById('reply-banner').classList.remove('hidden');
      document.getElementById('msg-text-input').focus();
    }

    function clearReplyTarget() {
      replyTarget = null;
      document.getElementById('reply-banner').classList.add('hidden');
    }

    function renderTicks(msg) {
      if (Number(msg.is_read) === 1) {
        return '<span class="text-sky-500 font-bold" title="Read">✓✓</span>';
      }
      return '<span class="text-gray-400 font-bold" title="Sent">✓</span>';
    }

    async function loadMessages(scrollBottom) {
      if (!activeChat) return;
      const query = activeChat.kind === 'group'
        ? 'group_id=' + activeChat.id
        : 'peer_id=' + activeChat.id;
      const data = await api('/api/messages?' + query);
      const messages = data.messages || [];
      messages.forEach((m) => { messageCache[m.id] = m; });

      const area = document.getElementById('messages-area');
      const wasAtBottom = area.scrollHeight - area.scrollTop - area.clientHeight < 60;

      area.innerHTML = messages.map((m) => {
        const isMe = m.sender_id === currentUser.id;
        const bubbleClass = isMe
          ? 'bg-[#d9fdd3] dark:bg-emerald-900 self-end'
          : 'bg-white dark:bg-gray-800 self-start';

        const deleted = Number(m.is_deleted) === 1;
        const replyPreview = m.reply_to_id
          ? '<div class="text-[11px] px-2.5 py-1 mb-1 rounded-lg bg-black/5 dark:bg-white/10 border-l-2 border-emerald-600 truncate">' +
            escapeHTML(m.reply_deleted ? 'This message was deleted' : (m.reply_type === 'image' ? 'Photo' : m.reply_content || 'Message')) + '</div>'
          : '';

        let bodyHtml = '';
        if (deleted) {
          bodyHtml = '<div class="text-sm italic text-gray-500 dark:text-gray-400">This message was deleted</div>';
        } else if (m.type === 'text') {
          bodyHtml = '<div class="text-sm whitespace-pre-wrap">' + escapeHTML(m.content) + '</div>';
        } else if (m.type === 'image') {
          bodyHtml = '<img src="' + m.content + '" onclick="openPhotoLightbox(this.src)" class="max-w-[250px] rounded-lg my-1 cursor-zoom-in" title="Click to view full photo" />';
        } else if (m.type === 'audio') {
          bodyHtml = '<audio controls src="' + m.content + '" class="max-w-[230px] h-9 my-1"></audio>';
        }

        const senderTag = activeChat.kind === 'group' && !isMe
          ? '<div class="text-[11px] font-bold text-emerald-700 dark:text-emerald-300 mb-0.5">' + escapeHTML(m.sender_name || '') + '</div>'
          : '';

        const tickHtml = isMe ? renderTicks(m) : '';
        const actionsHtml = !deleted
          ? '<div class="flex items-center gap-2 mt-1 text-[11px] text-gray-500 dark:text-gray-400">' +
            '<button type="button" onclick="setReplyTarget(' + m.id + ')" class="hover:underline">Reply</button>' +
            (isMe ? '<button type="button" onclick="deleteSingleMessage(' + m.id + ')" class="text-red-500 hover:underline">Delete</button>' : '') +
            '<span class="ml-auto flex items-center gap-1">' + formatTime(m.created_at) + ' ' + tickHtml + '</span></div>'
          : '<div class="text-[10px] text-gray-400 text-right mt-0.5">' + formatTime(m.created_at) + '</div>';

        return '<div class="max-w-[80%] px-3.5 py-2 rounded-2xl shadow ' + bubbleClass + '">' +
          senderTag + replyPreview + bodyHtml + actionsHtml + '</div>';
      }).join('');

      if (scrollBottom || wasAtBottom) {
        area.scrollTop = area.scrollHeight;
      }
    }

    async function deleteSingleMessage(messageId) {
      await api('/api/messages/delete', { method: 'POST', body: JSON.stringify({ message_id: messageId }) });
      showToast('Message deleted');
      await loadMessages(false);
      loadChats();
    }

    async function sendTextMessage(e) {
      e.preventDefault();
      if (!activeChat) return;
      const input = document.getElementById('msg-text-input');
      const text = input.value.trim();
      if (!text) return;
      input.value = '';
      const payload = {
        type: 'text',
        content: text,
        reply_to_id: replyTarget ? replyTarget.id : null,
      };
      if (activeChat.kind === 'group') payload.group_id = activeChat.id;
      else payload.receiver_id = activeChat.id;

      clearReplyTarget();
      await api('/api/messages', { method: 'POST', body: JSON.stringify(payload) });
      await loadMessages(true);
      loadChats();
    }

    function sendImageMessage(e) {
      const file = e.target.files[0];
      if (!file || !activeChat) return;
      compressImage(file, async (base64) => {
        try {
          const payload = {
            type: 'image',
            content: base64,
            reply_to_id: replyTarget ? replyTarget.id : null,
          };
          if (activeChat.kind === 'group') payload.group_id = activeChat.id;
          else payload.receiver_id = activeChat.id;

          clearReplyTarget();
          await api('/api/messages', { method: 'POST', body: JSON.stringify(payload) });
          await loadMessages(true);
          loadChats();
        } catch (err) {
          showToast(err.message, true);
        }
      });
      e.target.value = '';
    }

    async function toggleVoiceRecord() {
      if (!activeChat) return;
      const btn = document.getElementById('voice-btn');
      if (!isRecording) {
        try {
          const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
          const mimeType = (typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported && MediaRecorder.isTypeSupported('audio/webm'))
            ? 'audio/webm'
            : '';
          mediaRecorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
          audioChunks = [];
          mediaRecorder.ondataavailable = (ev) => { if (ev.data && ev.data.size > 0) audioChunks.push(ev.data); };
          mediaRecorder.onstop = () => {
            const blob = new Blob(audioChunks, { type: mediaRecorder.mimeType || 'audio/webm' });
            const reader = new FileReader();
            reader.onload = async () => {
              try {
                const payload = { type: 'audio', content: reader.result };
                if (activeChat.kind === 'group') payload.group_id = activeChat.id;
                else payload.receiver_id = activeChat.id;
                await api('/api/messages', { method: 'POST', body: JSON.stringify(payload) });
                await loadMessages(true);
                loadChats();
              } catch (err) {
                showToast(err.message, true);
              }
            };
            reader.readAsDataURL(blob);
            stream.getTracks().forEach((t) => t.stop());
          };
          mediaRecorder.start();
          isRecording = true;
          btn.classList.add('bg-red-600', 'text-white');
          showToast('Recording voice note... Click mic again to send.');
        } catch {
          showToast('Microphone permission denied.', true);
        }
      } else {
        mediaRecorder.stop();
        isRecording = false;
        btn.classList.remove('bg-red-600', 'text-white');
      }
    }

    function promptDeleteChat() {
      if (!activeChat || activeChat.kind !== 'dm') return;
      document.getElementById('confirm-title').textContent = 'Delete Chat?';
      document.getElementById('confirm-desc').textContent = 'This will clear all messages in this chat from your account.';
      document.getElementById('confirm-modal').classList.remove('hidden');
      document.getElementById('confirm-yes-btn').onclick = async () => {
        await api('/api/chats/delete', { method: 'POST', body: JSON.stringify({ peer_id: activeChat.id }) });
        closeConfirm();
        showToast('Chat deleted');
        activeChat = null;
        document.getElementById('active-chat-box').classList.add('hidden');
        document.getElementById('no-chat-selected').classList.remove('hidden');
        loadChats();
      };
    }

    function closeConfirm() {
      document.getElementById('confirm-modal').classList.add('hidden');
    }

    function openStoryModal() { document.getElementById('story-modal').classList.remove('hidden'); }
    function closeStoryModal() { document.getElementById('story-modal').classList.add('hidden'); }
    function setStoryType(t) {
      storyType = t;
      document.getElementById('story-text-box').classList.toggle('hidden', t !== 'text');
      document.getElementById('story-img-box').classList.toggle('hidden', t !== 'image');
    }
    function pickStoryColor(c) { storyColor = c; }
    function previewStoryImg(e) {
      const file = e.target.files[0];
      if (!file) return;
      document.getElementById('story-file-label').textContent = file.name;
      compressImage(file, (b64) => { storyImageBase64 = b64; });
    }

    async function submitStory() {
      try {
        if (storyType === 'text') {
          const text = document.getElementById('story-text-input').value.trim();
          if (!text) return showToast('Write something first!', true);
          await api('/api/stories', { method: 'POST', body: JSON.stringify({ media_type: 'text', content: text, bg_color: storyColor }) });
          document.getElementById('story-text-input').value = '';
        } else {
          if (!storyImageBase64) return showToast('Choose an image first!', true);
          const caption = document.getElementById('story-caption-input').value.trim();
          await api('/api/stories', { method: 'POST', body: JSON.stringify({ media_type: 'image', content: storyImageBase64, caption }) });
          document.getElementById('story-caption-input').value = '';
          storyImageBase64 = '';
        }
        closeStoryModal();
        showToast('Story posted for 24 hours!');
        loadStories();
      } catch (err) {
        showToast(err.message, true);
      }
    }

    async function loadStories() {
      const data = await api('/api/stories');
      storyCache = data.stories || [];
      const bar = document.getElementById('stories-bar');
      if (!storyCache.length) {
        bar.innerHTML = '<div class="text-xs text-gray-400 py-2">No stories yet. Tap + Add!</div>';
        return;
      }
      bar.innerHTML = storyCache.map((s) => {
        const postedPreview = s.media_type === 'image'
          ? (s.caption ? s.caption : 'Photo')
          : s.content;
        const innerPreview = s.media_type === 'image'
          ? '<img src="' + s.content + '" class="w-full h-full object-cover" />'
          : '<span class="px-1.5 text-[10px] leading-tight line-clamp-2 font-semibold">' + escapeHTML(s.content) + '</span>';

        return '<button type="button" onclick="openStoryById(' + s.id + ')" class="flex flex-col items-center gap-1 shrink-0 w-16">' +
          '<div class="p-0.5 rounded-xl bg-emerald-500 w-14 h-14">' +
          '<div class="w-full h-full rounded-[10px] overflow-hidden flex items-center justify-center text-white" style="background:' + (s.media_type === 'text' ? s.bg_color : '#111827') + '">' + innerPreview + '</div></div>' +
          '<span class="text-[11px] font-medium w-full truncate text-center">' + escapeHTML(postedPreview) + '</span></button>';
      }).join('');
    }

    async function openStoryById(storyId) {
      const s = storyCache.find((x) => x.id === storyId);
      if (!s) return;
      activeStoryId = s.id;

      await api('/api/stories/view', { method: 'POST', body: JSON.stringify({ story_id: s.id }) });
      await loadStories();
      const updated = storyCache.find((x) => x.id === storyId) || s;

      const viewer = document.getElementById('story-viewer');
      viewer.classList.remove('hidden');
      viewer.style.backgroundColor = updated.media_type === 'text' ? updated.bg_color : '#090d11';

      const av = document.getElementById('viewer-avatar');
      av.style.backgroundColor = updated.avatar_color;
      av.innerHTML = avatarHtml(updated.display_name, updated.avatar_color, updated.avatar_url);
      document.getElementById('viewer-name').textContent = updated.display_name + ' (@' + updated.username + ')';
      document.getElementById('viewer-time').textContent = formatTime(updated.created_at);

      document.getElementById('viewer-delete-btn').classList.toggle('hidden', updated.user_id !== currentUser.id);

      const body = document.getElementById('viewer-body');
      body.innerHTML = updated.media_type === 'image'
        ? '<img src="' + updated.content + '" onclick="openPhotoLightbox(this.src)" class="max-h-[55vh] rounded-2xl shadow-2xl cursor-zoom-in" />'
        : '<div class="text-white text-2xl font-bold leading-relaxed">' + escapeHTML(updated.content) + '</div>';

      document.getElementById('viewer-caption').textContent = updated.caption || '';
      document.getElementById('viewer-like-count').textContent = String(updated.like_count || 0);
      document.getElementById('viewer-like-btn').classList.toggle('bg-rose-600', Boolean(updated.liked_by_me));

      document.getElementById('viewer-stats-line').textContent =
        'Views: ' + (updated.view_count || 0) + ' • Likes: ' + (updated.like_count || 0);
      document.getElementById('viewer-likers-line').textContent = updated.likers && updated.likers.length
        ? 'Liked by: ' + updated.likers.map((l) => l.display_name).join(', ')
        : 'No likes yet';
      document.getElementById('viewer-viewers-line').textContent = updated.viewers && updated.viewers.length
        ? 'Viewed by: ' + updated.viewers.map((v) => v.display_name).join(', ')
        : '';

      const prog = document.getElementById('story-progress');
      prog.style.transition = 'none';
      prog.style.width = '0%';
      setTimeout(() => {
        prog.style.transition = 'width 8s linear';
        prog.style.width = '100%';
      }, 30);
    }

    async function toggleLikeCurrentStory() {
      if (!activeStoryId) return;
      await api('/api/stories/like', { method: 'POST', body: JSON.stringify({ story_id: activeStoryId }) });
      await loadStories();
      openStoryById(activeStoryId);
    }

    async function sendStoryReply() {
      if (!activeStoryId) return;
      const input = document.getElementById('story-reply-input');
      const msg = input.value.trim();
      if (!msg) return;
      input.value = '';
      await api('/api/stories/reply', { method: 'POST', body: JSON.stringify({ story_id: activeStoryId, message: msg }) });
      showToast('Reply sent!');
      loadChats();
    }

    async function deleteCurrentStory() {
      if (!activeStoryId) return;
      await api('/api/stories/delete', { method: 'POST', body: JSON.stringify({ story_id: activeStoryId }) });
      closeStoryViewer();
      showToast('Story deleted');
      loadStories();
    }

    function closeStoryViewer() {
      activeStoryId = null;
      document.getElementById('story-viewer').classList.add('hidden');
    }

    function compressImage(file, cb) {
      const reader = new FileReader();
      reader.onload = (ev) => {
        const img = new Image();
        img.onload = () => {
          const canvas = document.createElement('canvas');
          const maxW = 800;
          const scale = Math.min(1, maxW / img.width);
          canvas.width = img.width * scale;
          canvas.height = img.height * scale;
          const ctx = canvas.getContext('2d');
          ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
          cb(canvas.toDataURL('image/jpeg', 0.72));
        };
        img.src = ev.target.result;
      };
      reader.readAsDataURL(file);
    }

    function formatTime(ts) {
      return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    }

    
    function escapeHTML(str) {
      return String(str).replace(/[&<>'"]/g, (t) => ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        "'": '&#39;',
        '"': '&quot;',
      }[t]));
    }


    init();
  </script>
</body>
</html>`;

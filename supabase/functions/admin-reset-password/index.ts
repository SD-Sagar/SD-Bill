const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Content-Type': 'application/json'
};

function respond(status, body) {
  return new Response(JSON.stringify(body), { status, headers: corsHeaders });
}

Deno.serve(async request => {
  if (request.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  if (request.method !== 'POST') return respond(405, { error: 'Method not allowed.' });

  const supabaseUrl = Deno.env.get('SUPABASE_URL');
  const anonKey = Deno.env.get('SUPABASE_ANON_KEY');
  const authorization = request.headers.get('Authorization');
  if (!supabaseUrl || !anonKey || !authorization) {
    return respond(401, { error: 'An authenticated administrator session is required.' });
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return respond(400, { error: 'Invalid request body.' });
  }
  if (!body.userId || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(body.userId)) {
    return respond(400, { error: 'A valid target user ID is required.' });
  }

  const headers = { apikey: anonKey, Authorization: authorization };
  const callerResponse = await fetch(`${supabaseUrl}/auth/v1/user`, { headers });
  if (!callerResponse.ok) return respond(401, { error: 'Your session is invalid or expired.' });
  const caller = await callerResponse.json();

  const callerProfileResponse = await fetch(
    `${supabaseUrl}/rest/v1/profiles?select=is_admin,account_status&user_id=eq.${encodeURIComponent(caller.id)}`,
    { headers }
  );
  if (!callerProfileResponse.ok) return respond(403, { error: 'Could not verify administrator access.' });
  const callerProfiles = await callerProfileResponse.json();
  if (callerProfiles[0]?.is_admin !== true || callerProfiles[0]?.account_status !== 'active') {
    return respond(403, { error: 'Administrator access required.' });
  }

  const targetResponse = await fetch(
    `${supabaseUrl}/rest/v1/profiles?select=email,is_admin&user_id=eq.${encodeURIComponent(body.userId)}`,
    { headers }
  );
  if (!targetResponse.ok) return respond(400, { error: 'Could not find the target account.' });
  const targets = await targetResponse.json();
  const target = targets[0];
  if (!target?.email || target.is_admin) {
    return respond(400, { error: 'The target account is unavailable or is an administrator.' });
  }

  const resetResponse = await fetch(`${supabaseUrl}/auth/v1/recover`, {
    method: 'POST',
    headers: { apikey: anonKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: target.email })
  });
  if (!resetResponse.ok) {
    const result = await resetResponse.json().catch(() => ({}));
    return respond(502, {
      error: typeof result.msg === 'string' ? result.msg : 'Supabase could not send the reset email.'
    });
  }
  return respond(200, { sent: true });
});

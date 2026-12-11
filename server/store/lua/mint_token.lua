-- Provisions a CLI token for one OS user, retiring whatever token that user
-- held. One token per OS user, so a re-provision cannot leave a second live
-- credential behind.
--
-- The token is either freshly minted or supplied by the caller (the owner
-- token a token-mode server registers at every boot). Registering the token
-- an OS user already holds, for the same owner, changes nothing, so a restart
-- is a no-op. A supplied token that another OS user held moves to this one,
-- and that user's mapping is dropped so revoking them cannot cut it.
-- KEYS: tokenUser, token
-- ARGV: 1 owner, 2 osUser, 3 now, 4 tokenHash, 5 keyPrefix
local userKey, tokKey = KEYS[1], KEYS[2]
local owner, osUser, now, tokenHash, prefix = ARGV[1], ARGV[2], ARGV[3], ARGV[4], ARGV[5]

local old = redis.call('GET', userKey)
if old ~= false and old ~= '' and old ~= tokenHash then
  redis.call('DEL', prefix .. 'token:' .. old)
end

if redis.call('EXISTS', tokKey) == 1 then
  local prevOwner = redis.call('HGET', tokKey, 'owner')
  local prevOsUser = redis.call('HGET', tokKey, 'osUser')
  if old == tokenHash and prevOwner == owner and prevOsUser == osUser then
    return {'ok', 'unchanged'}
  end
  if prevOsUser ~= false and prevOsUser ~= osUser then
    local prevUserKey = prefix .. 'tokenuser:' .. prevOsUser
    if redis.call('GET', prevUserKey) == tokenHash then
      redis.call('DEL', prevUserKey)
    end
  end
  redis.call('HSET', tokKey, 'owner', owner, 'osUser', osUser, 'createdAt', now)
  redis.call('HINCRBY', tokKey, 'ver', 1)
else
  redis.call('HSET', tokKey, 'ver', '1', 'owner', owner, 'osUser', osUser, 'createdAt', now)
end
redis.call('SET', userKey, tokenHash)
return {'ok', 'written'}

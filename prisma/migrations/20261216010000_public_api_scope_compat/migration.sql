-- Explicit API scopes now gate lifecycle operations that were previously callable
-- by any active client_id. Preserve the existing activation flow for credentials
-- that were already granted activation creation, without changing runtime scope
-- checks or widening credentials that have no activation:create permission. Offline
-- grant access is intentionally not added: administrators must grant it explicitly
-- to the credentials that still need that operation.
UPDATE product_credentials
SET scopes = ARRAY(
  SELECT DISTINCT scope
  FROM unnest(scopes || ARRAY[
    'activation:heartbeat',
    'activation:deactivate',
    'entitlements:read'
  ]::text[]) AS scope
  ORDER BY scope
)
WHERE 'activation:create' = ANY(scopes);

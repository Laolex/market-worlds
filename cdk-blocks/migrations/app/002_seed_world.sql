-- Seed the default world. No dev-user/membership rows: the world must stay
-- memberless so the auth bootstrap owner can claim it.
INSERT INTO worlds (id, name, scope, owner_id) VALUES ('solana-main','Solana Market World','solana','local-user') ON CONFLICT (id) DO NOTHING;

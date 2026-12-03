-- Billing: one Stripe subscription per workspace ($99/month, unlimited people and agents).
-- Until a workspace subscribes, `status` is 'trialing' and trial_ends_at decides whether it can write.
-- Once it has a subscription, `status` mirrors Stripe's subscription status.

ALTER TABLE workspaces ADD COLUMN stripe_customer_id TEXT;
ALTER TABLE workspaces ADD COLUMN stripe_subscription_id TEXT;
ALTER TABLE workspaces ADD COLUMN period_end INTEGER;      -- paid through (ms)
ALTER TABLE workspaces ADD COLUMN cancel_at INTEGER;       -- set when it's cancelled at the period's end (ms)
ALTER TABLE workspaces ADD COLUMN billing_event_at INTEGER; -- the newest Stripe event applied (s), so late ones are ignored
CREATE INDEX workspaces_stripe_customer ON workspaces(stripe_customer_id);

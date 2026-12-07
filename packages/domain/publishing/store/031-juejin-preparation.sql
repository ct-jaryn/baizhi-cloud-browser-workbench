-- An explicit human check can release the account from a prior ambiguity
-- without changing the underlying dispatch, original draft or content guard.
DROP INDEX IF EXISTS publishing_account_dispatch_guard;

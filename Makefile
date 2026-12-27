# What CI runs. Run it before pushing.
.PHONY: preflight
preflight:
	npm ci --no-audit --no-fund
	npm run typecheck:sdk
	npm run test:sdk

include puddle.mk

.PHONY: test
# --allow-run has no list: killing a timed-out git's process group (Deno.kill)
# needs unscoped run access.
test: ## Run every extension test
	$(DENO) test --allow-read --allow-write --allow-run --allow-env --allow-net=127.0.0.1 extensions/models/

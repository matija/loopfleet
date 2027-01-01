.PHONY: deps dev verify release

deps:
	npm install
	npm install --prefix frontend

dev: deps
	npm run tauri dev

verify:
	npm run verify

release:
	bash build/release-all.sh

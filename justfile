# tablefaker task runner — run `just` to list recipes.

# List available recipes
default:
    @just --list

# Install dependencies from the lockfile
install:
    npm ci

# Remove build output and packed tarballs
clean:
    rm -rf dist tablefaker-*.tgz

# Compile TypeScript to dist/
build:
    npm run build

# Type-check sources and tests
typecheck:
    npm run typecheck

# Run the test suite
test:
    npm test

# Clean, build, type-check and test
check: clean build typecheck test

# Show what would be published, without writing a tarball
pack-dry: build
    npm pack --dry-run

# Build a local tarball (tablefaker-<version>.tgz) for inspection or local install
pack: check
    npm pack
    mv tablefaker-*.tgz tgz/

# Show the npm account you are logged in as
whoami:
    npm whoami

# Log in to the npm registry
login:
    npm login

# Bump the version: just version patch|minor|major|<x.y.z>
version bump:
    npm version {{bump}}

# Publish to npm without uploading (shows the final file list)
publish-dry: check
    npm publish --dry-run

# Publish to npm (pass extra flags, e.g. `just publish --tag next` or `--otp 123456`)
publish *args: check
    npm whoami
    npm publish {{args}}

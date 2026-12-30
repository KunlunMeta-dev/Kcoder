#!/bin/bash
set -e

if [[ ${1:-} == --help ]]; then
  echo "Usage: bash bundle-artifact.sh (from the project root)"
  exit 0
fi
if [[ $# != 0 || -L bundle.html || -d bundle.html || -L .parcelrc ]]; then
  echo "Check the project root, bundle.html and .parcelrc before bundling." >&2
  exit 1
fi
echo "📦 Bundling React app to single HTML artifact..."

# Check if we're in a project directory
if [ ! -f "package.json" ]; then
  echo "❌ Error: No package.json found. Run this script from your project root."
  exit 1
fi

# Check if index.html exists
if [ ! -f "index.html" ]; then
  echo "❌ Error: No index.html found in project root."
  echo "   This script requires an index.html entry point."
  exit 1
fi

# Install bundling dependencies
echo "📦 Installing bundling dependencies..."
pnpm add -D parcel @parcel/config-default parcel-resolver-tspaths html-inline

# Create Parcel config with tspaths resolver
if [ ! -f ".parcelrc" ]; then
  echo "🔧 Creating Parcel configuration with path alias support..."
  cat > .parcelrc << 'EOF'
{
  "extends": "@parcel/config-default",
  "resolvers": ["parcel-resolver-tspaths", "..."]
}
EOF
fi

# Stage this run separately. Keep dist and the last good bundle intact on failure.
stage=$(mktemp -d ./.artifact-build.XXXXXXXX)
trap 'rm -rf -- "$stage"' EXIT
pnpm exec parcel build index.html --dist-dir "$stage/dist" --public-url ./ --no-source-maps
pnpm exec html-inline "$stage/dist/index.html" > "$stage/bundle.html"
test -s "$stage/bundle.html"
mv "$stage/bundle.html" bundle.html

# Get file size
FILE_SIZE=$(du -h bundle.html | cut -f1)

echo ""
echo "✅ Bundle complete!"
echo "📄 Output: bundle.html ($FILE_SIZE)"
echo ""
echo "Check offline behavior in a clean browser before sharing."
echo "To test locally: open bundle.html in your browser"
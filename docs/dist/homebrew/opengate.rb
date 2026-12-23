# Homebrew formula TEMPLATE for Golden Gate (opengate). NOT TESTED on a Mac: this host has no brew/ruby;
# the tarball layout it relies on (package/dist/cli.js, zero dependencies) was checked with tar + node.
#
# Where it goes: a tap repo named  <owner>/homebrew-opengate  ->  Formula/opengate.rb
#   brew tap <owner>/opengate && brew install opengate
# Each release: bump `url`, `sha256` (from the release's SHA256SUMS) and remove `version` if the url carries it.
#
# The release must be reachable WITHOUT a login. While the GitHub repo is private the url below answers 404 to
# brew (and to everyone else); either make the repo (or a public mirror holding the release assets) public, or
# do not publish the tap yet. Do not put a token in a formula.
class Opengate < Formula
  desc "Tamper-evident action ledger and approval gate for AI coding agents"
  homepage "https://github.com/sudoemru/golden-gate"
  url "https://github.com/sudoemru/golden-gate/releases/download/v0.9.0-beta.36/sudoemru-open-gate-0.9.0-beta.36.tgz"
  version "0.9.0-beta.36"
  sha256 "46d61284239e6c475a7fe025de0643f21c23e547e7a4c51f55b6a9170a10462b"
  license "MIT"

  # engines.node is >=22.13: `node` (current) satisfies it, and so does node@22 / node@24 if you prefer to pin.
  depends_on "node"

  def install
    system "npm", "install", *std_npm_args
    bin.install_symlink libexec.glob("bin/*")
  end

  def caveats
    <<~EOS
      Nothing is wired yet. Connect your agents (it shows what it will change first):
        opengate init
        opengate doctor
    EOS
  end

  test do
    assert_match version.to_s, shell_output("#{bin}/opengate --version")
  end
end

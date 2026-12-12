// Explicit opt-in for DSH's separate built-in model provider in the same Node thread.
import { readFileSync } from 'node:fs'
import { X509Certificate } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'
import tls from 'node:tls'

function loadProviderCertificate() {
  const path = join(homedir(), '.dsh/local-proxy/provider-server.pem')
  let cert
  try {
    cert = new X509Certificate(readFileSync(path))
  } catch (error) {
    if (error.code === 'ENOENT') return
    throw error
  }
  if (cert.ca || !cert.subjectAltName || !cert.verify(cert.publicKey)) {
    throw Error('Expected a self-signed server certificate with SAN, not a CA')
  }
  const pem = cert.toString()
  const roots = tls.getCACertificates('default')
  if (!roots.some(root => root.trim() === pem.trim())) tls.setDefaultCACertificates([...roots, pem])
}

try {
  loadProviderCertificate()
} catch (error) {
  console.warn('[local-proxy] DSH provider certificate unavailable:', error.message)
}

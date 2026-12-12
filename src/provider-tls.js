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
  if (cert.ca) {
    // A CA requires a separate explicit fingerprint, never implicitly trust arbitrary roots.
    const pin = readFileSync(join(homedir(), '.dsh/local-proxy/provider-ca.sha256'), 'utf8').trim().toLowerCase()
    if (pin !== cert.fingerprint256.replaceAll(':', '').toLowerCase() || !cert.verify(cert.publicKey))
      throw Error('DSH provider CA fingerprint mismatch')
  } else if (!cert.subjectAltName || !cert.verify(cert.publicKey)) {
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

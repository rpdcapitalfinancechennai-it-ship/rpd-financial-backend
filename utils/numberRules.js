// numberRules.js


// 🔹 Global sequence helper (starts from 1)
function nextSequence(lastSeq) {
  return lastSeq + 1;
}


// 🔹 FD receipt number builder (global sequence)
function buildFDReceipt(seq) {
  return `RPD/FD/${1000 + seq}`;
}

// 🔹 FD No Due Certificate number builder (global sequence)
function buildFDNoDueCertNo(seq) {
  return `RPD/FD/NDC/${1000 + seq}`;
}

// 🔹 Loan No Due Certificate number builder (global sequence)
function buildLoanNoDueCertNo(seq) {
  return `RPD/L/NDC/${1000 + seq}`;
}



module.exports = { nextSequence, buildFDReceipt, buildFDNoDueCertNo, buildLoanNoDueCertNo };

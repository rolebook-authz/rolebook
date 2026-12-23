; With no rule read, the decision is NOT_GRANTED for the accumulated state and for the scan.
(set-logic QF_UF)
(declare-const deny Bool)
(declare-const allow Bool)
(declare-const foundDeny Bool)
(declare-const foundAllow Bool)
; Execution: the decision a state stands for. ALLOWED is 10, EXPLICIT_DENY 01, NOT_GRANTED 00.
(define-fun out_t ((d Bool) (a Bool)) Bool (and a (not d)))
(define-fun out_f ((d Bool) (a Bool)) Bool d)
; Execution: Core's deny-first scan returns at the first pass that found a match.
(define-fun scan_t () Bool (ite foundDeny false (ite foundAllow true false)))
(define-fun scan_f () Bool (ite foundDeny true false))
(assert (not deny))
(assert (not allow))
(assert (not foundDeny))
(assert (not foundAllow))
(check-sat)
(assert (not (and
  (not (out_t deny allow))
  (not (out_f deny allow))
  (not scan_t)
  (not scan_f))))
(check-sat)

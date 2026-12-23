; If no rule read so far matched and the next one does not match, the decision is NOT_GRANTED.
(set-logic QF_UF)
(declare-const deny Bool)
(declare-const allow Bool)
(declare-const isDeny Bool)
(declare-const vt Bool)
(declare-const vf Bool)
; Execution: the decision a state stands for. ALLOWED is 10, EXPLICIT_DENY 01, NOT_GRANTED 00.
(define-fun out_t ((d Bool) (a Bool)) Bool (and a (not d)))
(define-fun out_f ((d Bool) (a Bool)) Bool d)
; Execution: append one eligible rule. A deny matches T or U, an allow only T.
(define-fun deny2 () Bool (or deny (and isDeny (not vf))))
(define-fun allow2 () Bool (or allow (and (not isDeny) vt)))
(assert (not (and vt vf)))
(assert (not deny))
(assert (not allow))
; The next rule is a deny with a false condition or an allow whose condition is not true.
(assert (or (and isDeny vf) (and (not isDeny) (not vt))))
(check-sat)
(assert (not (and
  (not (out_t deny2 allow2))
  (not (out_f deny2 allow2)))))
(check-sat)

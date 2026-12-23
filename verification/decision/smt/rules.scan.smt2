; Core's deny-first scan agrees with the accumulated state on every list. The setup is the
; induction hypothesis for the rules already read. Core runs the allow pass only when the deny pass
; found nothing, so foundAllow is unconstrained when foundDeny is set.
(set-logic QF_UF)
(declare-const deny Bool)
(declare-const allow Bool)
(declare-const isDeny Bool)
(declare-const vt Bool)
(declare-const vf Bool)
(declare-const foundDeny Bool)
(declare-const foundAllow Bool)
; Execution: the decision a state stands for. ALLOWED is 10, EXPLICIT_DENY 01, NOT_GRANTED 00.
(define-fun out_t ((d Bool) (a Bool)) Bool (and a (not d)))
(define-fun out_f ((d Bool) (a Bool)) Bool d)
; Execution: append one eligible rule. A deny matches T or U, an allow only T.
(define-fun deny2 () Bool (or deny (and isDeny (not vf))))
(define-fun allow2 () Bool (or allow (and (not isDeny) vt)))
; Execution: the condition match in Core, then each pass, which stops at its first match.
(define-fun match () Bool (or vt (and isDeny (not vt) (not vf))))
(define-fun foundDeny2 () Bool (ite foundDeny true (and isDeny match)))
(define-fun foundAllow2 () Bool (ite foundAllow true (and (not isDeny) match)))
(define-fun scan_t () Bool (ite foundDeny2 false (ite foundAllow2 true false)))
(define-fun scan_f () Bool (ite foundDeny2 true false))
(assert (not (and vt vf)))
(assert (= foundDeny deny))
(assert (or foundDeny (= foundAllow allow)))
(check-sat)
(assert (not (and
  (= foundDeny2 deny2)
  (or foundDeny2 (= foundAllow2 allow2))
  (= scan_t (out_t deny2 allow2))
  (= scan_f (out_f deny2 allow2)))))
(check-sat)

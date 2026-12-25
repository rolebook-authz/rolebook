; Appending one rule moves the accumulated state exactly as the decision table moves the decision.
(set-logic QF_UF)
; Specification: the decision after one more rule, as cells of the previous decision (pt, pf), the
; rule effect and the condition value. The first list holds the ALLOWED cells, the second the
; EXPLICIT_DENY cells.
(define-fun next_t ((pt Bool) (pf Bool) (d Bool) (vt Bool) (vf Bool)) Bool
  (or (and pt (not d) vt) (and pt (not d) (not vt) (not vf)) (and pt (not d) vf)
      (and pt d vf)
      (and (not pt) (not pf) (not d) vt)))
(define-fun next_f ((pt Bool) (pf Bool) (d Bool) (vt Bool) (vf Bool)) Bool
  (or pf
      (and pt d vt) (and pt d (not vt) (not vf))
      (and (not pt) (not pf) d vt) (and (not pt) (not pf) d (not vt) (not vf))))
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
(check-sat)
(assert (not (and
  (= (out_t deny2 allow2) (next_t (out_t deny allow) (out_f deny allow) isDeny vt vf))
  (= (out_f deny2 allow2) (next_f (out_t deny allow) (out_f deny allow) isDeny vt vf)))))
(check-sat)

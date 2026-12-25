; Some list of two rules is decided NOT_GRANTED.
(set-logic QF_UF)
(declare-const d1 Bool)
(declare-const vt Bool)
(declare-const vf Bool)
(declare-const d2 Bool)
(declare-const wt Bool)
(declare-const wf Bool)
; Execution: the decision a state stands for. ALLOWED is 10, EXPLICIT_DENY 01, NOT_GRANTED 00.
(define-fun out_t ((d Bool) (a Bool)) Bool (and a (not d)))
(define-fun out_f ((d Bool) (a Bool)) Bool d)
; Execution: read two rules, first (d1, vt, vf) and then (d2, wt, wf), from the initial state.
(define-fun deny () Bool (or (and d1 (not vf)) (and d2 (not wf))))
(define-fun allow () Bool (or (and (not d1) vt) (and (not d2) wt)))
(assert (not (and vt vf)))
(assert (not (and wt wf)))
(assert (not (out_t deny allow)))
(assert (not (out_f deny allow)))
(check-sat)

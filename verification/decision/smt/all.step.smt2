; Reading one more child moves the "all" loop state exactly as the table moves the folded value.
; Both state bits may be set: an unknown child followed by a stopping child sets both.
(set-logic QF_UF)
(define-fun all_t ((at Bool) (af Bool) (bt Bool) (bf Bool)) Bool (and at bt))
(define-fun all_f ((at Bool) (af Bool) (bt Bool) (bf Bool)) Bool
  (or (and af bf) (and af (not bt) (not bf)) (and af bt)
      (and (not at) (not af) bf) (and at bf)))
(declare-const stop Bool)
(declare-const seen Bool)
(declare-const ct Bool)
(declare-const cf Bool)
(define-fun fin_t ((s Bool) (u Bool)) Bool (and (not s) (not u)))
(define-fun fin_f ((s Bool) (u Bool)) Bool s)
(define-fun stop2 () Bool (or stop cf))
(define-fun seen2 () Bool (or seen (and (not stop) (not cf) (not ct))))
(assert (not (and ct cf)))
(check-sat)
(assert (not (and
  (= (fin_t stop2 seen2) (all_t (fin_t stop seen) (fin_f stop seen) ct cf))
  (= (fin_f stop2 seen2) (all_f (fin_t stop seen) (fin_f stop seen) ct cf)))))
(check-sat)

## GFM 与数学 / 逻辑公式 QA

| 语义 | 公式 | 状态 |
| :--- | :--- | ---: |
| 蕴含与否定 | $\forall x,\;P(x)\implies\neg Q(x)$ | **有效** |
| 条件概率 | $P(A\mid B)=\frac{P(A\cap B)}{P(B)}$ | ~~待核对~~ |
| 集合 | $\{x\in A\mid x>0\}$ | `\mid` |

- [x] 列表中的行内公式 \(p \lor q\)
  - [ ] 嵌套公式 $\exists y\,R(x,y)$

> 引用中的多行公式：
>
> \[
> \begin{aligned}
> A &\Leftrightarrow B \\
> \neg(A\land B) &\equiv \neg A \lor \neg B
> \end{aligned}
> \]

$$
\begin{pmatrix} a_{11} & a_{12} \\ a_{21} & a_{22} \end{pmatrix}
\qquad f(x)=\begin{cases} x^2 & x>0 \\ 0 & x\le 0 \end{cases}
$$

$$
\begin{array}{c|c|c}
p&q&p\to q\\ \hline
\top&\top&\top\\
\top&\bot&\bot\\
\bot&\top&\top\\
\bot&\bot&\top
\end{array}
$$

积分和极限： $\int_{0}^{\infty} e^{-x^2}\,dx=\frac{\sqrt{\pi}}{2}$，$\lim_{n\to\infty}\sum_{k=1}^n \frac{1}{n^2}=0$。
嵌套分式：$\frac{1}{1+\frac{1}{1+x}}$。**强调中的公式 $a_b$**。
实体与转义：\$5，$5 and $10，$5–$10，\$x\$。金额在公式中：$\text{cost \$5}$。

``const s = `$x_i$` ``，`$literal$`，未闭合反引号 ` 与其后的公式 $z_i$。

- 列表代码围栏：
  ```js
  const math = '$this_is_code$';
  ```

引用代码：

> ~~~tex
> $this_is_also_code$
> ~~~

    $this_is_indented_code$

坏公式 $\unknownCommand{7}$，后续公式 $1+1=2$ 仍正常。

#!/usr/bin/env python3
"""Simple Tkinter calculator GUI with +, -, *, / and a Clear (C) button."""

import sys

try:
    import tkinter as tk
except ImportError:
    print("tkinter not available.")
    sys.exit(1)


def evaluate(text):
    """Evaluate an arithmetic expression; return int/float or raise."""
    result = eval(text, {"__builtins__": {}}, {})
    if isinstance(result, complex) or not isinstance(result, (int, float)):
        raise ValueError("not a real number")
    return result


def format_number(value):
    if isinstance(value, float) and value.is_integer():
        return str(int(value))
    return f"{value:.10g}"


class Calculator(tk.Tk):
    def __init__(self):
        super().__init__()
        self.title("Calculator")
        self.resizable(False, False)
        self.expression = "0"
        self._build_ui()

    def _build_ui(self):
        self.display_var = tk.StringVar()
        self.display_var.set("0")
        disp = tk.Label(self, textvariable=self.display_var,
                        font=("Arial", 28), anchor="e",
                        bg="#333", fg="white", relief="solid", borderwidth=2)
        disp.pack(padx=8, pady=8, fill="x")

        keys = ["7", "8", "9", "/",
                "4", "5", "6", "-",
                "1", "2", "3", "*",
                "0", ".", "+",
                "C", "CE", "=", "="]
        for r in range(4):
            for c in range(4):
                k = keys[r * 4 + c]
                tk.Button(self, text=k,
                          command=lambda k=k: self.on_key(k)).grid(
                    row=r, column=c, padx=2, pady=2, sticky="nsew")
        for i in range(4):
            self.grid_rowconfigure(i, weight=1)
        for i in range(4):
            self.grid_columnconfigure(i, weight=1)

    def on_key(self, key):
        if key == "C":
            self.expression = "0"
        elif key == "CE":
            # clear the last entry: trailing operator or last character
            if self.expression and self.expression[-1] in "+-*/":
                self.expression = self.expression[:-1]
            elif self.expression not in ("0", ""):
                self.expression = self.expression[:-1] or "0"
        elif key in "+-*/":
            # avoid stacking operators: replace trailing operator if present
            if self.expression.endswith(tuple("+-*/")):
                self.expression = self.expression[:-1]
            self.expression += key
        elif key == "=":
            self.expression = self._compute()
        else:
            # digit or decimal point
            if self.expression in ("0", ""):
                self.expression = key
            elif key == "." and "." not in self.expression:
                self.expression += "."
            elif key not in self.expression:
                self.expression += key
        self.display_var.set(self.expression)

    def _compute(self):
        try:
            value = evaluate(self.expression)
            self.expression = format_number(value)
            self.display_var.set(self.expression)
        except Exception:
            self.display_var.set("Error")
            self.expression = "Error"


if __name__ == "__main__":
    Calculator().mainloop()
